use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    ControlTurnResult, CreateSessionResult, ManageMessageQueueResult,
    ManageMessageQueueResultState, SendTurnResult,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FlockEntry, FlockStateEntry, ProtectFailureKind, RepoError,
    RoomKey, RoostQuery, RoostUpdateRef, RpcResult, ServerMessage, TxId, WireValue,
    decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
use crate::e2ee_runtime::{ROOST_WRITER_SEED, SIGN_MEMBER_TURN};
use crate::host_bridge::ClientHostBridge;
use crate::port::{LodyClientPort, WorkspaceRolePolicy};
use crate::rooms::{flock_key, session_doc_id, wire_value_from_json};
use crate::rpc::roost_access::{
    read_session_doc_root_strict, require_attached_remote_if_cloud_online, roost_read_sync,
    sync_roost_before_index_read,
};
use crate::rpc::roost_upload_confirm::{RoostUploadOutcome, confirm_room_upload_bounded};
use crate::rpc::turns::{SaveExtras, plan_mq_mutation};
use crate::runtime::LodyClientRuntime;
use crate::{ClientStartConfig, RemoteFeatureRpcReply, RemoteMachineRpcPort};

struct R16Backend(ServerProfile);
#[async_trait]
impl AuthAndAccessPort for R16Backend {
    async fn verify_machine_access(
        &self,
        _: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn verify_delegated_machine_access(
        &self,
        _: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("user-r16".to_string())))
    }
}
#[async_trait]
impl StreamsTokenPort for R16Backend {
    async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "network_down"))
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _: &WorkspaceId,
        _: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "network_down"))
    }
}
impl LodyControlBackend for R16Backend {
    fn profile(&self) -> &ServerProfile {
        &self.0
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}

struct R16RpcPort {
    steer_reply: Mutex<PortResult<Value>>,
    methods: Mutex<Vec<String>>,
}
impl R16RpcPort {
    fn new(reply: PortResult<Value>) -> Self {
        Self {
            steer_reply: Mutex::new(reply),
            methods: Mutex::new(Vec::new()),
        }
    }
}
#[async_trait]
impl RemoteMachineRpcPort for R16RpcPort {
    async fn send_feature_rpc(
        &self,
        _: &WorkspaceId,
        _: &MachineId,
        _: &str,
        method: &str,
        _: Value,
        _: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.methods.lock().push(method.to_string());
        let reply = self.steer_reply.lock().clone()?;
        Ok(RemoteFeatureRpcReply {
            result: reply,
            responder_device_id: "dev-r16".to_string(),
        })
    }
}

struct R16Bridge {
    rpc: Option<Arc<R16RpcPort>>,
}
#[async_trait]
impl ClientHostBridge for R16Bridge {
    async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-r16".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        self.rpc.as_deref().map(|r| r as &dyn RemoteMachineRpcPort)
    }
}

struct R16E2ee {
    mode: Mutex<WorkspaceSecurityMode>,
    state: Mutex<Option<E2eeStateV2>>,
    fail_content_grant: AtomicBool,
}
impl R16E2ee {
    fn new(
        mode: WorkspaceSecurityMode,
        state: Option<E2eeStateV2>,
        fail_content_grant: bool,
    ) -> Self {
        Self {
            mode: Mutex::new(mode),
            state: Mutex::new(state),
            fail_content_grant: AtomicBool::new(fail_content_grant),
        }
    }
}
#[async_trait]
impl ClientE2eeEngine for R16E2ee {
    fn pinned_mode(&self, _: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        Some(self.mode.lock().clone())
    }
    fn verify_and_pin_mode(&self, _: &WorkspaceId, m: &WorkspaceSecurityMode) -> PortResult<()> {
        *self.mode.lock() = m.clone();
        Ok(())
    }
    async fn state_v2(&self, _: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self.state.lock().clone())
    }
    async fn content_grant(&self, _: &WorkspaceId, _: &str) -> PortResult<StreamsSyncToken> {
        if self.fail_content_grant.load(Ordering::SeqCst) {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "network_down_transient",
            ))
        } else {
            Ok(StreamsSyncToken {
                token: "grant-r16".to_string(),
                sync_url: "https://streams.lody.ai".to_string(),
                expires_at_epoch_ms: 9_999_999_999_000,
            })
        }
    }
    async fn seal_outbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
        Ok(b.to_vec())
    }
    async fn open_inbound_bytes(&self, _: &WorkspaceId, b: &[u8]) -> PortResult<Vec<u8>> {
        Ok(b.to_vec())
    }
    async fn execute_s5_rpc(&self, method: &str, _: Value) -> PortResult<Value> {
        match method {
            ROOST_WRITER_SEED => Ok(json!({ "seedB64": STANDARD.encode([0x66u8; 32]) })),
            SIGN_MEMBER_TURN => Ok(json!({ "e2eeIntent": "sig-r16" })),
            _ => Err(PortError::capability_unavailable(method)),
        }
    }
}

fn r16_profile(with_streams: bool) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-r16".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: with_streams.then(|| "https://streams.lody.ai".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

fn r16_temp_dir(label: &str) -> std::path::PathBuf {
    let id = crate::util::random_uuid_v4().expect("uuid");
    let dir = std::env::temp_dir().join(format!("lody-r16-{label}-{id}"));
    std::fs::create_dir_all(&dir).expect("mkdir");
    dir
}

fn r16_meta_entries(sid: &SessionId, backend: Option<&str>) -> Vec<FlockEntry> {
    let doc_id = session_doc_id(sid);
    let mut entries = vec![
        FlockEntry {
            key: flock_key(&["e", "machine-m-r16"]),
            value: wire_value_from_json(&json!(true)).expect("wv"),
        },
        FlockEntry {
            key: flock_key(&["m", "machine-m-r16", "protocolCapabilities"]),
            value: wire_value_from_json(&json!({ "sessionHistory": 5 })).expect("wv"),
        },
        FlockEntry {
            key: flock_key(&["m", "machine-m-r16", "agents"]),
            value: wire_value_from_json(&json!([{
                "id": "cfg-1",
                "cliType": "builtin",
                "agentType": "claude-code",
                "name": "Claude",
            }]))
            .expect("wv"),
        },
    ];
    if let Some(hb) = backend {
        entries.extend([
            FlockEntry {
                key: flock_key(&["e", &doc_id]),
                value: wire_value_from_json(&json!(true)).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", &doc_id, "id"]),
                value: wire_value_from_json(&json!(sid.0)).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", &doc_id, "machineId"]),
                value: wire_value_from_json(&json!("m-r16")).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", &doc_id, "agentConfigId"]),
                value: wire_value_from_json(&json!("cfg-1")).expect("wv"),
            },
            FlockEntry {
                key: flock_key(&["m", &doc_id, "historyBackend"]),
                value: wire_value_from_json(&json!(hb)).expect("wv"),
            },
        ]);
    }
    entries
}

/// Regression for `#556` P0-1: an online cloud-synced workspace (`streams_sync_url: Some`,
/// `read_only_offline: false`) in `WorkspaceRemoteState::Degraded` MUST fail closed across
/// `confirm_room_upload_bounded`, `require_attached_remote_if_cloud_online`, strict remote
/// pulls, and `createSession`, while preserving live custody/halt/role precedence and
/// standalone local-only (`streams_sync_url: None`) behavior.
#[tokio::test]
async fn r16_p0_1_degraded_remote_fail_closed() {
    let ws = WorkspaceId("ws-r16-degraded".to_string());
    let sid = SessionId("61616161-6161-4616-8616-616161616101".to_string());
    let meta_entries = r16_meta_entries(&sid, None);
    let (client_io, server_io) = duplex(64 * 1024);
    let entries_srv = meta_entries.clone();
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut tx = 1u64;
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let data = match env.request {
                ClientRequest::DocRead { .. } => {
                    let wv: WireValue = serde_json::from_value(json!({})).expect("wv");
                    RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: wv,
                    }
                }
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(tx),
                    entries: entries_srv.clone(),
                },
                ClientRequest::FlockScanPage { .. } => {
                    let page_entries: Vec<FlockStateEntry> = entries_srv
                        .iter()
                        .map(|e| FlockStateEntry {
                            key: e.key.clone(),
                            value: e.value.clone(),
                            deleted: false,
                        })
                        .collect();
                    let examined_rows = page_entries.len();
                    RpcResult::FlockPage {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        page: loro_repo_client::loro_repo_types::FlockReadPage {
                            entries: page_entries,
                            cursor: None,
                            eof: true,
                            examined_rows,
                            examined_bytes: 128,
                        },
                    }
                }
                _ => {
                    tx += 1;
                    RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                    }
                }
            };
            let reply = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
            {
                break;
            }
        }
    });

    let unlocked = E2eeStateV2::Unlocked {
        workspace_id: ws.clone(),
        genesis_hash: "aa".repeat(32),
        epoch: Some(1),
        can_seal_writes: true,
        installed_epochs: vec![1],
        write_grace_deadline_ms: None,
    };
    let e2ee = Arc::new(R16E2ee::new(
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "aa".repeat(32),
        },
        Some(unlocked.clone()),
        true,
    ));
    let profile = r16_profile(true);
    let rt = Arc::new(LodyClientRuntime::new(
        RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        ),
        Arc::new(R16Backend(profile.clone())),
        Arc::new(R16Bridge { rpc: None }),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    let dir = r16_temp_dir("p0-1-degraded");
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.clone(),
        initial_workspace_id: Some(ws.clone()),
        read_only_offline: false,
    })
    .await
    .expect("start degraded cloud workspace");
    assert!(rt.remote_streams_configured());
    assert!(!rt.namespace_has_remote(&ws));

    let ns = rt.open_namespace(&ws).await.expect("open ns");
    let doc_room = RoomKey::doc(session_doc_id(&sid));

    // 1. Strict pull helper fails closed with Unavailable("workspace_remote_degraded").
    let pull_err = require_attached_remote_if_cloud_online(&rt, &ws)
        .expect_err("degraded cloud workspace must reject strict remote pull");
    assert_eq!(pull_err.kind, PortErrorKind::Unavailable);
    assert_eq!(pull_err.message, "workspace_remote_degraded");

    let doc_err = read_session_doc_root_strict(&rt, &ns, &ws, &sid)
        .await
        .expect_err("read_session_doc_root_strict must fail closed on degraded");
    assert_eq!(doc_err.kind, PortErrorKind::Unavailable);
    assert_eq!(doc_err.message, "workspace_remote_degraded");

    let roost_err = sync_roost_before_index_read(roost_read_sync(&rt, &ws), &ns, &ws, &sid)
        .await
        .expect_err("sync_roost_before_index_read must fail closed on degraded");
    assert!(
        matches!(roost_err, crate::session_sync_roost::RoostReadError::Port(ref e) if e.kind == PortErrorKind::Unavailable && e.message == "workspace_remote_degraded"),
        "unexpected roost_err: {roost_err:?}"
    );

    // 2. `confirm_room_upload_bounded` returns OfflineOrTimeout("workspace_remote_degraded").
    assert_eq!(
        confirm_room_upload_bounded(
            &rt,
            &ns,
            &ws,
            &sid,
            std::slice::from_ref(&doc_room),
            false,
            200
        )
        .await,
        RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("workspace_remote_degraded".to_string()),
        }
    );

    // 3. `createSession` with preferRoost=false reaches confirm_room_upload_bounded -> Unknown.
    let created_raw = rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "workspaceId": ws.0,
                "machineId": "m-r16",
                "agentConfigId": "cfg-1",
                "preferRoost": false,
                "userId": "user-r16",
            }),
        )
        .await
        .expect("degraded createSession must return Unknown");
    let created: CreateSessionResult = serde_json::from_value(created_raw).expect("decode");
    assert!(
        matches!(created, CreateSessionResult::Unknown { session: Some(_) }),
        "degraded createSession must NOT return Created: {created:?}"
    );

    // 4. `createSession` with preferRoost=true fails closed on strict `:meta` pull.
    let prefer_err = rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "workspaceId": ws.0,
                "machineId": "m-r16",
                "agentConfigId": "cfg-1",
                "preferRoost": true,
                "userId": "user-r16",
            }),
        )
        .await
        .expect_err("preferRoost createSession must fail closed when degraded");
    assert_eq!(prefer_err.kind, PortErrorKind::Unavailable);
    assert_eq!(prefer_err.message, "workspace_remote_degraded");

    // 5. Custody/role/halt precedence still wins over `workspace_remote_degraded`.
    rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
    assert_eq!(
        confirm_room_upload_bounded(
            &rt,
            &ns,
            &ws,
            &sid,
            std::slice::from_ref(&doc_room),
            false,
            200
        )
        .await,
        RoostUploadOutcome::WriteBlocked {
            reason: "workspace_read_only".to_string(),
            http_status: Some(403),
        }
    );
    rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
    *e2ee.state.lock() = Some(E2eeStateV2::Wiped {
        workspace_id: ws.clone(),
        wiped_reason: "revoked".to_string(),
    });
    assert_eq!(
        confirm_room_upload_bounded(
            &rt,
            &ns,
            &ws,
            &sid,
            std::slice::from_ref(&doc_room),
            false,
            200
        )
        .await,
        RoostUploadOutcome::Terminal {
            reason: "e2ee_device_revoked".to_string(),
        }
    );
    *e2ee.state.lock() = Some(unlocked);
    ns.set_receive_halted(true);
    assert_eq!(
        confirm_room_upload_bounded(
            &rt,
            &ns,
            &ws,
            &sid,
            std::slice::from_ref(&doc_room),
            false,
            200
        )
        .await,
        RoostUploadOutcome::Terminal {
            reason: "e2ee_upgrade_required".to_string(),
        }
    );
    ns.set_receive_halted(false);

    // 6. Standalone local-only (`streams_sync_url: None`) still returns Ok(false) & Confirmed.
    let (local_io, local_srv_io) = duplex(64 * 1024);
    let local_srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(local_srv_io);
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let reply = ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                },
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
            {
                break;
            }
        }
    });
    let local_profile = r16_profile(false);
    let local_e2ee = Arc::new(R16E2ee::new(WorkspaceSecurityMode::Plaintext, None, false));
    let local_rt = Arc::new(LodyClientRuntime::new(
        RepoClient::new(
            Box::new(FramedStreamTransport::new(local_io)),
            ClientOptions::default(),
        ),
        Arc::new(R16Backend(local_profile.clone())),
        Arc::new(R16Bridge { rpc: None }),
        local_e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    let local_dir = r16_temp_dir("p0-1-standalone");
    local_rt
        .start(ClientStartConfig {
            server_profile: local_profile,
            base_data_dir: local_dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start standalone");
    let local_ns = local_rt.open_namespace(&ws).await.expect("open local ns");
    assert!(!require_attached_remote_if_cloud_online(&local_rt, &ws).expect("local ok"));
    assert_eq!(
        confirm_room_upload_bounded(&local_rt, &local_ns, &ws, &sid, &[doc_room], false, 200).await,
        RoostUploadOutcome::Confirmed
    );

    srv.abort();
    local_srv.abort();
    drop(std::fs::remove_dir_all(&dir));
    drop(std::fs::remove_dir_all(&local_dir));
}

/// Regression for `#555` P1-1: Roost `sendTurn(guide=true)` when daemon returns
/// `{ applied: false, recoveryOwned: false, disposition: "busy" }` MUST NOT promote (stays
/// `pending_apply` with `uncertain_input` + `"unknown"` receipt, zero `state:`/`:meta`/
/// `session/dispatch-turn` writes, returning `Unknown`), while `recoveryOwned: true` stays
/// Branch (b) `Uploaded { awaiting_guide: Some(true) }`.
#[tokio::test]
async fn r16_p1_1_busy_without_recovery_owned_never_promotes() {
    for (recovery_owned, turn_id) in [(false, "u-r16-busy-norec"), (true, "u-r16-busy-rec")] {
        let ws = WorkspaceId(format!("ws-r16-busy-{recovery_owned}"));
        let sid = SessionId("62626262-6262-4626-8626-626262626201".to_string());
        let meta_entries = r16_meta_entries(&sid, Some("roost"));
        let roost_writes = Arc::new(AtomicUsize::new(0));
        let meta_batches = Arc::new(AtomicUsize::new(0));
        let rw_srv = Arc::clone(&roost_writes);
        let mb_srv = Arc::clone(&meta_batches);
        let doc_val = json!({
            "meta": { "sessionId": sid.0, "queuePaused": false },
            "history": [],
            "mq": [],
            "humanInputReceipts": {}
        });
        let (client_io, server_io) = duplex(64 * 1024);
        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut tx = 1u64;
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let data = match env.request {
                    ClientRequest::DocRead { .. } => {
                        let wv: WireValue = serde_json::from_value(doc_val.clone()).expect("wv");
                        RpcResult::DocSnapshot {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            value: wv,
                        }
                    }
                    ClientRequest::RoostWriteBatch { .. } => {
                        rw_srv.fetch_add(1, Ordering::SeqCst);
                        tx += 1;
                        let tid = format!("{tx:032x}");
                        RpcResult::RoostBatch {
                            tx_id: TxId(tx),
                            updates: vec![RoostUpdateRef {
                                turn_id_hex: tid,
                                seq: 0,
                            }],
                            before: "0".to_string(),
                            through: "1".to_string(),
                            metadata_attached: false,
                            derived_indexes_applied: false,
                            replayed: Vec::new(),
                            once_results: Vec::new(),
                        }
                    }
                    ClientRequest::RoostRead { query, .. } => match query {
                        RoostQuery::Headers { .. } => {
                            let wv: WireValue =
                                serde_json::from_value(json!({ "data": { "headers": [] } }))
                                    .expect("wv");
                            RpcResult::DocSnapshot {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                value: wv,
                            }
                        }
                        _ => {
                            let wv: WireValue =
                                serde_json::from_value(json!({ "data": { "rows": [] } }))
                                    .expect("wv");
                            RpcResult::DocSnapshot {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                value: wv,
                            }
                        }
                    },
                    ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        entries: meta_entries.clone(),
                    },
                    ClientRequest::FlockScanPage { .. } => {
                        let page_entries: Vec<FlockStateEntry> = meta_entries
                            .iter()
                            .map(|e| FlockStateEntry {
                                key: e.key.clone(),
                                value: e.value.clone(),
                                deleted: false,
                            })
                            .collect();
                        let examined_rows = page_entries.len();
                        RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries: page_entries,
                                cursor: None,
                                eof: true,
                                examined_rows,
                                examined_bytes: 128,
                            },
                        }
                    }
                    ClientRequest::FlockBatch { .. } => {
                        mb_srv.fetch_add(1, Ordering::SeqCst);
                        tx += 1;
                        RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                        }
                    }
                    _ => {
                        tx += 1;
                        RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                        }
                    }
                };
                let reply = ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let rpc = Arc::new(R16RpcPort::new(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": recovery_owned,
            "disposition": "busy",
        }))));
        let profile = r16_profile(false);
        let e2ee = Arc::new(R16E2ee::new(WorkspaceSecurityMode::Plaintext, None, false));
        let rt = Arc::new(LodyClientRuntime::new(
            RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            ),
            Arc::new(R16Backend(profile.clone())),
            Arc::new(R16Bridge {
                rpc: Some(Arc::clone(&rpc)),
            }),
            e2ee as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        let dir = r16_temp_dir(turn_id);
        rt.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start");
        let (_, ns, catalog_coord, session_coord) =
            crate::rpc::resolve_s1_s2_ctx(&rt, Some(ws.clone()))
                .await
                .expect("s1s2");
        drop(
            session_coord
                .open_session(
                    lody_mobile_projection::OpenSessionParams {
                        session_id: sid.0.clone(),
                        history_start: None,
                        history_anchor_id: None,
                    },
                    true,
                )
                .await,
        );
        let doc = crate::rooms::session_doc(&ns, &sid);
        let meta_fields: std::collections::BTreeMap<String, Value> = [
            ("id".to_string(), json!(sid.0)),
            ("machineId".to_string(), json!("m-r16")),
            ("agentConfigId".to_string(), json!("cfg-1")),
            ("historyBackend".to_string(), json!("roost")),
        ]
        .into_iter()
        .collect();
        let res = crate::rpc::roost_steer_write::send_roost_guide_turn(
            crate::rpc::roost_write::RoostSendTurnContext {
                runtime: &rt,
                ws: &ws,
                ns: &ns,
                sid: &sid,
                doc: &doc,
                catalog_coord: &catalog_coord,
                session_coord: &session_coord,
                target_machine_id: "m-r16",
                turn_id: turn_id.to_string(),
                user_id: "user-r16",
                now_ms: 1_760_000_000_000,
                iso: "2026-12-19T00:00:00.000Z",
                composed_text: "guide text",
                input_config: &json!({ "prompt": "guide text" }),
                e2ee_intent: None,
                background_task_id: None,
                meta_fields: &meta_fields,
                existing_confirmed_primary: None,
            },
            "asst-active",
        )
        .await
        .expect("send_roost_guide_turn");

        let methods = rpc.methods.lock().clone();
        assert_eq!(methods, vec!["session/steer".to_string()]);
        assert_eq!(
            roost_writes.load(Ordering::SeqCst),
            1,
            "must write ONLY the primary turn (0 state: promotion patches)"
        );
        assert_eq!(
            meta_batches.load(Ordering::SeqCst),
            0,
            "must NOT mutate :meta"
        );
        let (receipts, _, uncertain) = session_coord
            .session_steer_tracking_snapshot(&sid)
            .expect("steer tracking snapshot");
        if recovery_owned {
            assert_eq!(
                res,
                SendTurnResult::Uploaded {
                    id: turn_id.to_string(),
                    reason: Some("busy".to_string()),
                    awaiting_guide: Some(true),
                }
            );
            assert_eq!(receipts.get(turn_id).map(String::as_str), Some("waiting"));
            assert!(!uncertain.contains(turn_id));
        } else {
            assert_eq!(
                res,
                SendTurnResult::Unknown {
                    id: turn_id.to_string(),
                    reason: Some("steer_outcome_unknown".to_string()),
                }
            );
            assert_eq!(receipts.get(turn_id).map(String::as_str), Some("unknown"));
            assert!(uncertain.contains(turn_id));
        }

        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}

/// Regression for `#555` P1-2: Loro `controlTurn(action=steer)` hitting `OfflineOrTimeout`
/// on pre-RPC `doc_pre_upload` MUST CAS-remove `mq[message_id]` so `mq` and
/// `history(pending_apply)` never coexist, while keeping `uncertain_input` + `"unknown"` receipt.
#[tokio::test]
async fn r16_p1_2_loro_control_steer_doc_pre_upload_offline_removes_mq() {
    let ws = WorkspaceId("ws-r16-loro-pre-off".to_string());
    let sid = SessionId("63636363-6363-4636-8636-636363636301".to_string());
    let meta_entries = r16_meta_entries(&sid, Some("loro"));
    let doc_state = Arc::new(Mutex::new(json!({
        "meta": { "sessionId": sid.0, "queuePaused": false },
        "history": [{
            "id": "asst-1",
            "role": "assistant",
            "status": "running",
            "finished": false,
            "items": []
        }],
        "mq": [{
            "userTurnId": "q-r16-off",
            "operationId": "queue:q-r16-off",
            "userId": "user-r16",
            "task": "steer offline",
            "timestamp": "2026-12-19T00:00:00.000Z",
            "acpSessionConfig": {
                "prompt": "steer offline",
                "cliType": "builtin",
                "agentType": "claude-code"
            }
        }],
        "humanInputReceipts": { "q-r16-off": { "userId": "user-r16" } }
    })));
    let patch_count = Arc::new(AtomicUsize::new(0));
    let doc_srv = Arc::clone(&doc_state);
    let pc_srv = Arc::clone(&patch_count);
    let (client_io, server_io) = duplex(64 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut tx = 1u64;
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let data = match env.request {
                ClientRequest::DocRead { .. } => {
                    let wv: WireValue = serde_json::from_value(doc_srv.lock().clone()).expect("wv");
                    RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: wv,
                    }
                }
                ClientRequest::DocApplyPatch { patch, .. } => {
                    pc_srv.fetch_add(1, Ordering::SeqCst);
                    tx += 1;
                    let patch_json = serde_json::to_value(&patch).expect("patch json");
                    let ops = patch_json.as_array().expect("patch ops array");
                    let removes_mq = ops.iter().any(|op| {
                        op.get("op").and_then(Value::as_str) == Some("arr_splice")
                            && op.get("path") == Some(&json!(["mq"]))
                            && op.get("del").and_then(Value::as_u64) == Some(1)
                    });
                    let inserts_history = ops.iter().any(|op| {
                        op.get("op").and_then(Value::as_str) == Some("arr_splice")
                            && op.get("path") == Some(&json!(["history"]))
                            && op
                                .get("items")
                                .and_then(Value::as_array)
                                .is_some_and(|items| {
                                    items.iter().any(|item| {
                                        item["id"] == "q-r16-off"
                                            && item["status"] == "pending_apply"
                                    })
                                })
                    });
                    assert!(
                        removes_mq && inserts_history,
                        "INV-6 P0-1: single atomic pre-RPC CAS patch must BOTH remove mq[0] and insert history(pending_apply): {ops:?}"
                    );
                    let mut cur = doc_srv.lock();
                    cur["mq"].as_array_mut().expect("mq").clear();
                    cur["history"].as_array_mut().expect("history").push(json!({
                        "id": "q-r16-off",
                        "role": "user",
                        "status": "pending_apply",
                        "finished": true,
                        "read": false
                    }));
                    RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                    }
                }
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(tx),
                    entries: meta_entries.clone(),
                },
                ClientRequest::FlockScanPage { .. } => {
                    let page_entries: Vec<FlockStateEntry> = meta_entries
                        .iter()
                        .map(|e| FlockStateEntry {
                            key: e.key.clone(),
                            value: e.value.clone(),
                            deleted: false,
                        })
                        .collect();
                    let examined_rows = page_entries.len();
                    RpcResult::FlockPage {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        page: loro_repo_client::loro_repo_types::FlockReadPage {
                            entries: page_entries,
                            cursor: None,
                            eof: true,
                            examined_rows,
                            examined_bytes: 128,
                        },
                    }
                }
                ClientRequest::SyncRooms { .. } => {
                    let reply = ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::Suspended {},
                    };
                    if let Ok(frame) = encode_length_prefixed(&reply)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                    continue;
                }
                _ => {
                    tx += 1;
                    RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                    }
                }
            };
            let reply = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
            {
                break;
            }
        }
    });

    let unlocked = E2eeStateV2::Unlocked {
        workspace_id: ws.clone(),
        genesis_hash: "bb".repeat(32),
        epoch: Some(1),
        can_seal_writes: true,
        installed_epochs: vec![1],
        write_grace_deadline_ms: None,
    };
    let e2ee = Arc::new(R16E2ee::new(
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "bb".repeat(32),
        },
        Some(unlocked),
        true,
    ));
    let profile = r16_profile(true);
    let rt = Arc::new(LodyClientRuntime::new(
        RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        ),
        Arc::new(R16Backend(profile.clone())),
        Arc::new(R16Bridge { rpc: None }),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    let dir = r16_temp_dir("p1-2-loro-off");
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.clone(),
        initial_workspace_id: Some(ws.clone()),
        read_only_offline: false,
    })
    .await
    .expect("start");
    let (_, ns, catalog_coord, session_coord) =
        crate::rpc::resolve_s1_s2_ctx(&rt, Some(ws.clone()))
            .await
            .expect("s1s2");
    drop(
        session_coord
            .open_session(
                lody_mobile_projection::OpenSessionParams {
                    session_id: sid.0.clone(),
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await,
    );

    let doc = crate::rooms::session_doc(&ns, &sid);
    let meta_fields: std::collections::BTreeMap<String, Value> = [
        ("id".to_string(), json!(sid.0)),
        ("machineId".to_string(), json!("m-r16")),
        ("agentConfigId".to_string(), json!("cfg-1")),
        ("historyBackend".to_string(), json!("loro")),
    ]
    .into_iter()
    .collect();
    let parsed_ctrl: lody_mobile_projection::ControlTurnParams = serde_json::from_value(json!({
        "sessionId": sid.0,
        "action": "steer",
        "machineId": "m-r16",
        "turnId": "asst-1",
        "messageId": "q-r16-off",
        "interrupt": false,
    }))
    .expect("parse ControlTurnParams");
    let root_val = doc_state.lock().clone();
    let res = crate::rpc::steer::steer_queued_input(
        &rt,
        &ws,
        &ns,
        &sid,
        &doc,
        &root_val,
        &meta_fields,
        &catalog_coord,
        &session_coord,
        &parsed_ctrl,
        Some("asst-1"),
    )
    .await
    .expect("controlTurn steer offline must return structured NotApplied");
    assert_eq!(
        res,
        ControlTurnResult::NotApplied {
            reason: Some("workspace_remote_degraded".to_string()),
        }
    );
    assert_eq!(
        patch_count.load(Ordering::SeqCst),
        1,
        "INV-6 P0-1: history insert AND mq removal must commit in ONE atomic CAS patch before upload confirm"
    );
    assert!(
        doc_state.lock()["mq"].as_array().expect("mq").is_empty(),
        "mq item MUST be removed so mq and history(pending_apply) never coexist"
    );
    let (receipts, _, uncertain) = session_coord
        .session_steer_tracking_snapshot(&sid)
        .expect("steer tracking snapshot");
    assert_eq!(
        receipts.get("q-r16-off").map(String::as_str),
        Some("unknown")
    );
    assert!(uncertain.contains("q-r16-off"));

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// Regression for `#556` P1-1:
/// - `send_roost_direct_turn` maps `Forbidden` from `atomic_write_and_seal_roost_turn` to
///   structured `SendTurnResult::NotSent` (canonical reason) and post-commit `lody_mc_supp_v1`
///   errors to structured `SendTurnResult::Unknown`.
/// - `promote_roost_queued_item_to_stream` (`manageMessageQueue(send)`) maps post-Step-A
///   `Forbidden` on `RoostWriteBatch` to structured `ManageMessageQueueResult { state: Unknown }`.
/// - `createSession` preserves `CreateSessionResult::Created` / `Unknown` even when
///   post-commit `catalog_coord.flush_after_mutation()` fails with `Forbidden`.
#[tokio::test]
async fn r16_p1_1_post_write_forbidden_and_flush_failure_containment() {
    #[derive(Clone, Copy)]
    enum Case {
        DirectRoostWrite,
        DirectPostCommitSupp,
        PromoteRoostWrite,
        CreateSessionFlush,
    }

    let run_case = |label: &'static str, case: Case| async move {
        let ws = WorkspaceId(format!("ws-r16-p1-1-{label}"));
        let sid = SessionId("64646464-6464-4646-8646-646464646401".to_string());
        let meta_entries = r16_meta_entries(
            &sid,
            if matches!(case, Case::CreateSessionFlush) {
                None
            } else {
                Some("roost")
            },
        );
        let doc_val = if matches!(case, Case::DirectRoostWrite) {
            json!({
                "meta": { "sessionId": sid.0, "queuePaused": false },
                "history": [],
                "mq": [],
                "humanInputReceipts": {}
            })
        } else {
            json!({
                "meta": { "sessionId": sid.0, "queuePaused": false },
                "history": [],
                "mq": [{
                    "userTurnId": "q-r16-send",
                    "operationId": "queue:q-r16-send",
                    "userId": "user-r16",
                    "task": "promote me",
                    "timestamp": "2026-12-19T00:00:00.000Z",
                    "acpSessionConfig": {
                        "prompt": "promote me",
                        "cliType": "builtin",
                        "agentType": "claude-code"
                    }
                }],
                "humanInputReceipts": { "q-r16-send": { "userId": "user-r16" } }
            })
        };
        let meta_written = Arc::new(AtomicBool::new(false));
        let mw_srv = Arc::clone(&meta_written);
        let (client_io, server_io) = duplex(64 * 1024);
        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut tx = 1u64;
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let req_id = env.req_id;
                let reply = match env.request {
                    ClientRequest::DocRead { .. } => {
                        let wv: WireValue = serde_json::from_value(doc_val.clone()).expect("wv");
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                value: wv,
                            },
                        }
                    }
                    ClientRequest::RoostWriteBatch { .. } => match case {
                        Case::DirectRoostWrite | Case::PromoteRoostWrite => ServerMessage::Err {
                            req_id,
                            error: RepoError::ProtectionBlocked {
                                kind: ProtectFailureKind::Unauthorized,
                                message: "revoked:raw_roost_protect_err".to_string(),
                            },
                        },
                        _ => {
                            tx += 1;
                            ServerMessage::Ok {
                                req_id,
                                data: RpcResult::RoostBatch {
                                    tx_id: TxId(tx),
                                    updates: vec![RoostUpdateRef {
                                        turn_id_hex: format!("{tx:032x}"),
                                        seq: 0,
                                    }],
                                    before: "0".to_string(),
                                    through: "1".to_string(),
                                    metadata_attached: false,
                                    derived_indexes_applied: false,
                                    replayed: Vec::new(),
                                    once_results: Vec::new(),
                                },
                            }
                        }
                    },
                    ClientRequest::RoostCompareAndWriteIndex { .. }
                        if matches!(case, Case::DirectPostCommitSupp) =>
                    {
                        ServerMessage::Err {
                            req_id,
                            error: RepoError::ProtectionBlocked {
                                kind: ProtectFailureKind::Unauthorized,
                                message: "raw_supp_idx_protect_err".to_string(),
                            },
                        }
                    }
                    ClientRequest::RoostRead { query, .. } => {
                        let payload = match query {
                            RoostQuery::Headers { .. } => json!({ "data": { "headers": [] } }),
                            RoostQuery::IndexRead { keys } => {
                                json!({ "data": { "values_b64": vec![Value::Null; keys.len()] } })
                            }
                            _ => json!({ "data": { "rows": [] } }),
                        };
                        let wv: WireValue = serde_json::from_value(payload).expect("wv");
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                value: wv,
                            },
                        }
                    }
                    ClientRequest::FlockBatch { .. } => {
                        tx += 1;
                        mw_srv.store(true, Ordering::SeqCst);
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                            },
                        }
                    }
                    ClientRequest::FlockScan { .. } | ClientRequest::FlockScanPage { .. }
                        if matches!(case, Case::CreateSessionFlush)
                            && mw_srv.load(Ordering::SeqCst) =>
                    {
                        ServerMessage::Err {
                            req_id,
                            error: RepoError::ProtectionBlocked {
                                kind: ProtectFailureKind::Unauthorized,
                                message: "raw_flush_scan_protect_err".to_string(),
                            },
                        }
                    }
                    ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                        req_id,
                        data: RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            entries: meta_entries.clone(),
                        },
                    },
                    ClientRequest::FlockScanPage { .. } => {
                        let page_entries: Vec<FlockStateEntry> = meta_entries
                            .iter()
                            .map(|e| FlockStateEntry {
                                key: e.key.clone(),
                                value: e.value.clone(),
                                deleted: false,
                            })
                            .collect();
                        let examined_rows = page_entries.len();
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::FlockPage {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                                page: loro_repo_client::loro_repo_types::FlockReadPage {
                                    entries: page_entries,
                                    cursor: None,
                                    eof: true,
                                    examined_rows,
                                    examined_bytes: 128,
                                },
                            },
                        }
                    }
                    _ => {
                        tx += 1;
                        ServerMessage::Ok {
                            req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                            },
                        }
                    }
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let with_streams = matches!(case, Case::DirectPostCommitSupp);
        let e2ee = if with_streams {
            Arc::new(R16E2ee::new(
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "cc".repeat(32),
                },
                Some(E2eeStateV2::Unlocked {
                    workspace_id: ws.clone(),
                    genesis_hash: "cc".repeat(32),
                    epoch: Some(1),
                    can_seal_writes: true,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                }),
                true,
            ))
        } else {
            Arc::new(R16E2ee::new(WorkspaceSecurityMode::Plaintext, None, false))
        };
        let profile = r16_profile(with_streams);
        let rt = Arc::new(LodyClientRuntime::new(
            RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            ),
            Arc::new(R16Backend(profile.clone())),
            Arc::new(R16Bridge { rpc: None }),
            e2ee as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        let dir = r16_temp_dir(label);
        rt.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start");
        (ws, sid, rt, srv, dir)
    };

    // (a) `send_roost_direct_turn` RoostWriteBatch Forbidden -> canonical NotSent.
    {
        let (ws, sid, rt, srv, dir) = run_case("direct-roost-forb", Case::DirectRoostWrite).await;
        let raw = rt
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "text": "direct hi",
                    "userId": "user-r16",
                    "mcpServerIds": [],
                }),
            )
            .await
            .expect("sendTurn must return structured NotSent");
        let parsed: SendTurnResult = serde_json::from_value(raw).expect("decode");
        assert!(
            matches!(parsed, SendTurnResult::NotSent { ref reason, .. } if reason == "e2ee_device_revoked"),
            "expected canonical e2ee_device_revoked NotSent, got {parsed:?}"
        );
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    // (b) `send_roost_direct_turn` post-commit `lody_mc_supp_v1` Forbidden -> structured Unknown.
    {
        let (ws, sid, rt, srv, dir) =
            run_case("direct-supp-forb", Case::DirectPostCommitSupp).await;
        let (_, ns, catalog_coord, session_coord) =
            crate::rpc::resolve_s1_s2_ctx(&rt, Some(ws.clone()))
                .await
                .expect("s1s2");
        drop(
            session_coord
                .open_session(
                    lody_mobile_projection::OpenSessionParams {
                        session_id: sid.0.clone(),
                        history_start: None,
                        history_anchor_id: None,
                    },
                    true,
                )
                .await,
        );
        let doc = crate::rooms::session_doc(&ns, &sid);
        let meta_fields: std::collections::BTreeMap<String, Value> = [
            ("id".to_string(), json!(sid.0)),
            ("machineId".to_string(), json!("m-r16")),
            ("agentConfigId".to_string(), json!("cfg-1")),
            ("historyBackend".to_string(), json!("roost")),
        ]
        .into_iter()
        .collect();
        let parsed = crate::rpc::roost_write::send_roost_direct_turn(
            crate::rpc::roost_write::RoostSendTurnContext {
                runtime: &rt,
                ws: &ws,
                ns: &ns,
                sid: &sid,
                doc: &doc,
                catalog_coord: &catalog_coord,
                session_coord: &session_coord,
                target_machine_id: "m-r16",
                turn_id: "u-r16-supp".to_string(),
                user_id: "user-r16",
                now_ms: 1_760_000_000_000,
                iso: "2026-12-19T00:00:00.000Z",
                composed_text: "hi",
                input_config: &json!({ "prompt": "hi" }),
                e2ee_intent: None,
                background_task_id: None,
                meta_fields: &meta_fields,
                existing_confirmed_primary: None,
            },
        )
        .await
        .expect("post-commit supp Forbidden must return structured Unknown");
        assert_eq!(
            parsed,
            SendTurnResult::Unknown {
                id: "u-r16-supp".to_string(),
                reason: Some("forbidden".to_string()),
            }
        );
        let (_, _, uncertain) = session_coord
            .session_steer_tracking_snapshot(&sid)
            .expect("tracking snapshot");
        assert!(uncertain.contains("u-r16-supp"));
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    // (c) `manageMessageQueue(send)` post-Step-A RoostWriteBatch Forbidden -> structured Unknown.
    {
        let (ws, sid, rt, srv, dir) = run_case("promote-roost-forb", Case::PromoteRoostWrite).await;
        let raw = rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "machineId": "m-r16",
                    "action": "send",
                    "itemId": "q-r16-send",
                    "userId": "user-r16",
                }),
            )
            .await
            .expect("manageMessageQueue(send) must return structured Unknown");
        let parsed: ManageMessageQueueResult = serde_json::from_value(raw).expect("decode");
        assert_eq!(parsed.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(parsed.reason.as_deref(), Some("e2ee_device_revoked"));
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    // (d) `createSession` post-commit `flush_after_mutation()` Forbidden -> preserves Created.
    {
        let (ws, _, rt, srv, dir) = run_case("create-flush-forb", Case::CreateSessionFlush).await;
        let raw = rt
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws.0,
                    "machineId": "m-r16",
                    "agentConfigId": "cfg-1",
                    "preferRoost": false,
                    "userId": "user-r16",
                }),
            )
            .await
            .expect("flush_after_mutation failure must NOT abort createSession");
        let parsed: CreateSessionResult = serde_json::from_value(raw).expect("decode");
        assert!(
            matches!(parsed, CreateSessionResult::Created { .. }),
            "expected Created preserved despite flush error, got {parsed:?}"
        );
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}

/// Regression for `#556` P1-2: `manageMessageQueue(save)` with `retainedIds: None` retains
/// original attachments and appends `attachmentBlocks`, enforces combined attachment caps,
/// and still allows explicit deletion via `retainedIds: Some([])`.
#[test]
fn r16_p1_2_manage_mq_save_retains_originals_when_retained_ids_none() {
    let mk_img = |n: usize| {
        json!({
            "type": "image",
            "imageId": format!("img-r16-{n}"),
            "mimeType": "image/png",
            "sizeBytes": 128
        })
    };
    let mq_two = vec![json!({
        "userTurnId": "q-att",
        "userId": "user-r16",
        "task": "orig",
        "acpSessionConfig": {
            "prompt": "orig",
            "inputBlocks": [
                { "type": "text", "text": "orig" },
                mk_img(0),
                mk_img(1)
            ]
        }
    })];
    let root_two = json!({ "mq": mq_two });
    let extras = SaveExtras::default();

    // (a) retainedIds: None + 1 new attachment -> retains originals and appends new (3 total).
    let params_add = serde_json::from_value(json!({
        "sessionId": "s-1",
        "action": "save",
        "itemId": "q-att",
        "userId": "user-r16",
        "text": "updated",
        "attachmentBlocks": [mk_img(2)]
    }))
    .expect("parse save add");
    let (ops_add, state_add, _, _) =
        plan_mq_mutation(&params_add, &extras, &mq_two, 1_000, &root_two).expect("save add");
    assert_eq!(state_add, ManageMessageQueueResultState::Ok);
    let blocks_add = ops_add
        .iter()
        .find(|op| op["path"] == json!(["mq", 0, "acpSessionConfig"]))
        .expect("cfg op")["value"]["inputBlocks"]
        .as_array()
        .expect("inputBlocks");
    let non_text_add: Vec<&Value> = blocks_add
        .iter()
        .filter(|b| b["type"] != json!("text"))
        .collect();
    assert_eq!(non_text_add.len(), 3, "must retain 2 originals + 1 added");
    assert_eq!(non_text_add[0]["imageId"], mk_img(0)["imageId"]);
    assert_eq!(non_text_add[1]["imageId"], mk_img(1)["imageId"]);
    assert_eq!(non_text_add[2]["imageId"], mk_img(2)["imageId"]);

    // (b) retainedIds: None + attachmentBlocks: Some([]) -> retains 2 originals.
    let params_empty_add = serde_json::from_value(json!({
        "sessionId": "s-1",
        "action": "save",
        "itemId": "q-att",
        "userId": "user-r16",
        "text": "updated empty",
        "attachmentBlocks": []
    }))
    .expect("parse save empty add");
    let (ops_empty, _, _, _) =
        plan_mq_mutation(&params_empty_add, &extras, &mq_two, 1_000, &root_two)
            .expect("save empty add");
    let blocks_empty = ops_empty
        .iter()
        .find(|op| op["path"] == json!(["mq", 0, "acpSessionConfig"]))
        .expect("cfg op")["value"]["inputBlocks"]
        .as_array()
        .expect("inputBlocks");
    let non_text_empty: Vec<&Value> = blocks_empty
        .iter()
        .filter(|b| b["type"] != json!("text"))
        .collect();
    assert_eq!(
        non_text_empty.len(),
        2,
        "attachmentBlocks=[] with retainedIds=None must keep originals"
    );

    // (c) retainedIds: None + 5 originals + 4 new -> rejects with attachment_limit (9 > 8).
    let mut five_orig_blocks = vec![json!({ "type": "text", "text": "five" })];
    for i in 0..5 {
        five_orig_blocks.push(mk_img(i));
    }
    let mq_five = vec![json!({
        "userTurnId": "q-five",
        "userId": "user-r16",
        "task": "five",
        "acpSessionConfig": {
            "prompt": "five",
            "inputBlocks": five_orig_blocks
        }
    })];
    let root_five = json!({ "mq": mq_five });
    let params_over = serde_json::from_value(json!({
        "sessionId": "s-1",
        "action": "save",
        "itemId": "q-five",
        "userId": "user-r16",
        "text": "over",
        "attachmentBlocks": [mk_img(10), mk_img(11), mk_img(12), mk_img(13)]
    }))
    .expect("parse save over");
    let err_over = plan_mq_mutation(&params_over, &extras, &mq_five, 1_000, &root_five)
        .expect_err("5 originals + 4 added must reject with attachment_limit");
    assert_eq!(err_over.kind, PortErrorKind::InvalidInput);
    assert_eq!(err_over.message, "attachment_limit");

    // (d) retainedIds: Some([]) explicitly deletes all original attachments.
    let params_del = serde_json::from_value(json!({
        "sessionId": "s-1",
        "action": "save",
        "itemId": "q-att",
        "userId": "user-r16",
        "text": "text only",
        "retainedIds": []
    }))
    .expect("parse save delete");
    let (ops_del, _, _, _) =
        plan_mq_mutation(&params_del, &extras, &mq_two, 1_000, &root_two).expect("save delete");
    let blocks_del = ops_del
        .iter()
        .find(|op| op["path"] == json!(["mq", 0, "acpSessionConfig"]))
        .expect("cfg op")["value"]["inputBlocks"]
        .as_array()
        .expect("inputBlocks");
    assert!(
        blocks_del.iter().all(|b| b["type"] == json!("text")),
        "explicit retainedIds=[] must delete all original attachments: {blocks_del:?}"
    );
}
