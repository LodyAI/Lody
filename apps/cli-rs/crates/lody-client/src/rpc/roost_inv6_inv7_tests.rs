//! Deterministic unit regression tests for `INV-6` (Dual-Stack Roost + Loro Symmetry),
//! `INV-7` (Single Authoritative `Namespace` Slot Registry), and `INV-8` (Unconditional
//! Double-Paused `queue-resend:` Derivation).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use async_trait::async_trait;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{
    ControlTurnResult, CreateSessionResult, E2eeStateEvent, E2eeWorkspaceStateKind,
    ManageMessageQueueResult, ManageMessageQueueResultState, OpenSessionParams,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortError, PortErrorKind, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FlockEntry, FlockStateEntry, RepoError, RoomKey, RpcResult,
    ServerMessage, TxId, WireValue, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

use super::roost_write::{meta_indicates_roost_session_busy, resolve_promoted_mq_turn_identity};
use super::turns_helpers::append_mq_turn_doc_cas;
use crate::doc_bridge::ExternalDocBridgePort;
use crate::e2ee::{ClientE2eeEngine, E2eeStateV2, PlaintextStubE2eeEngine};
use crate::host_bridge::ClientHostBridge;
use crate::namespace_registry::WorkspaceNamespaceRegistry;
use crate::port::{ClientStartConfig, LodyClientPort};
use crate::rooms::{session_doc, session_doc_id, wire_value_from_json};
use crate::runtime::{DEFAULT_REMOTE_ID, LodyClientRuntime};
use crate::today::{
    MetaSessionTitleResolver, RepoTodayMetaStore, TodayMetaPort, TodayTitleResolverPort,
    parse_today_date,
};

struct TestBackend {
    profile: ServerProfile,
    user_id: String,
}

#[async_trait]
impl AuthAndAccessPort for TestBackend {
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
        Ok(Some(UserId(self.user_id.clone())))
    }
}

#[async_trait]
impl StreamsTokenPort for TestBackend {
    async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: "streams-tok-unit".to_string(),
            sync_url: self
                .profile
                .discovery
                .streams_sync_url
                .clone()
                .unwrap_or_default(),
            expires_at_epoch_ms: 9_999_999_999_999,
        })
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        ws: &WorkspaceId,
        _: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(ws).await
    }
}

impl LodyControlBackend for TestBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}

struct TestBridge;

#[async_trait]
impl ClientHostBridge for TestBridge {
    async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("host-tok-unit".to_string()))
    }
}

struct MutableModeE2ee {
    modes: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states: RwLock<BTreeMap<WorkspaceId, E2eeStateV2>>,
    degrade_content_grant: AtomicBool,
    runtime_event_sink: RwLock<Option<crate::e2ee_runtime::E2eeRuntimeEventSink>>,
}

impl MutableModeE2ee {
    fn new() -> Self {
        Self {
            modes: RwLock::new(BTreeMap::new()),
            states: RwLock::new(BTreeMap::new()),
            degrade_content_grant: AtomicBool::new(false),
            runtime_event_sink: RwLock::new(None),
        }
    }
    fn emit_revoked(&self, ws: &WorkspaceId) {
        if let Some(sink) = self.runtime_event_sink.read().clone() {
            sink(E2eeStateEvent {
                workspace_id: ws.0.clone(),
                state: E2eeWorkspaceStateKind::Revoked,
                genesis_hash: None,
                epoch: None,
                device_id: None,
                safety_number: None,
                reason: Some("device_revoked".to_string()),
                requires_recovery: None,
            });
        }
    }
    fn set_encrypted_unlocked(&self, ws: &WorkspaceId, genesis: &str) {
        self.modes.write().insert(
            ws.clone(),
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.to_string(),
            },
        );
        self.states.write().insert(
            ws.clone(),
            E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: genesis.to_string(),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            },
        );
    }
}

#[async_trait]
impl ClientE2eeEngine for MutableModeE2ee {
    fn pinned_mode(&self, ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.read().get(ws).cloned()
    }
    fn verify_and_pin_mode(
        &self,
        ws: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes.write().insert(ws.clone(), mode.clone());
        Ok(())
    }
    async fn seal_outbound_bytes(&self, _: &WorkspaceId, plain: &[u8]) -> PortResult<Vec<u8>> {
        Ok(plain.to_vec())
    }
    async fn open_inbound_bytes(&self, _: &WorkspaceId, payload: &[u8]) -> PortResult<Vec<u8>> {
        Ok(payload.to_vec())
    }
    async fn state_v2(&self, ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self.states.read().get(ws).cloned())
    }
    async fn content_grant(&self, _: &WorkspaceId, _: &str) -> PortResult<StreamsSyncToken> {
        if self.degrade_content_grant.load(Ordering::Acquire) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "network_unavailable",
            ));
        }
        Ok(StreamsSyncToken {
            token: "e2ee-grant-tok".to_string(),
            sync_url: "https://streams.test.local".to_string(),
            expires_at_epoch_ms: 9_999_999_999_999,
        })
    }
    async fn execute_s5_rpc(&self, method: &str, params: Value) -> PortResult<Value> {
        if method == crate::e2ee_runtime::SIGN_MEMBER_TURN {
            let turn_id = params["turnId"].as_str().unwrap_or("t");
            return Ok(json!({ "e2eeIntent": format!("sig:unit:{turn_id}") }));
        }
        Err(PortError::capability_unavailable("e2ee_engine"))
    }
    fn attach_runtime_event_sink(&self, sink: crate::e2ee_runtime::E2eeRuntimeEventSink) {
        *self.runtime_event_sink.write() = Some(sink);
    }
}

fn test_profile(online: bool) -> ServerProfile {
    ServerProfile {
        server_id: ServerId("self-hosted-inv67".to_string()),
        server_origin: "https://api.test.local".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-inv67".to_string(),
            control_api_url: "https://api.test.local/api".to_string(),
            auth_issuer_url: "https://api.test.local".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: online.then(|| "https://streams.test.local".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

fn temp_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lody-inv67-{label}-{}-{}",
        std::process::id(),
        crate::util::random_uuid_v4().expect("uuid")
    ));
    std::fs::create_dir_all(&dir).expect("mkdir");
    dir
}

/// `INV-7`: Verifies `WorkspaceNamespaceRegistry` single-slot reuse, anti-downgrade refusal,
/// concurrent `attach_workspace` / `try_promote_degraded_remote` serialization, and that
/// `LodyExternalDocBridge` + Today stores/resolvers never overwrite or orphan `RepoClient`'s
/// active workspace `Namespace` slot when `KeyringHoldReceiving` arrives.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inv7_registry_anti_downgrade_and_concurrent_attach_preserve_live_receive_halted_routing() {
    let (client_io, server_io) = duplex(128 * 1024);
    let fail_configure = Arc::new(AtomicBool::new(false));
    let fail_cfg_srv = Arc::clone(&fail_configure);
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
            let reply = match env.request {
                ClientRequest::ConfigureRemote { .. } if fail_cfg_srv.load(Ordering::Acquire) => {
                    ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::Storage("injected_degraded".into()),
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: wire_value_from_json(&json!({})).expect("wv"),
                    },
                },
                ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockEntries {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        entries: Vec::new(),
                    },
                },
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        page: loro_repo_client::loro_repo_types::FlockReadPage {
                            entries: Vec::new(),
                            cursor: None,
                            eof: true,
                            examined_rows: 0,
                            examined_bytes: 0,
                        },
                    },
                },
                ClientRequest::SyncRooms { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::SyncReport {
                        tx_id: TxId(tx),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                    },
                },
                _ => {
                    tx += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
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

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-inv7-unit".to_string());
    let genesis = "ab".repeat(32);

    // 1. Direct registry unit checks: reuse across differing `requested_remote_id`, fail-closed
    //    anti-downgrade (`Encrypted -> Plaintext`), and generation bump on `evict()`.
    let reg = WorkspaceNamespaceRegistry::new();
    let reg_e2ee = MutableModeE2ee::new();
    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: genesis.clone(),
    };
    reg_e2ee
        .verify_and_pin_mode(&ws, &enc_mode)
        .expect("pin encrypted mode");
    let ns_a = reg
        .reuse_or_open_namespace_with_mode_sync(
            &repo_client,
            &reg_e2ee,
            &ws,
            &enc_mode,
            None,
            false,
        )
        .expect("open encrypted ns");
    let ns_b = reg
        .reuse_or_open_namespace_with_mode_sync(
            &repo_client,
            &reg_e2ee,
            &ws,
            &enc_mode,
            Some(DEFAULT_REMOTE_ID.to_string()),
            false,
        )
        .expect("reuse live ns across remote_id mismatch");
    // Both handles must share the exact same underlying NamespaceState (halting one halts both).
    assert!(!ns_a.is_receive_halted());
    ns_b.set_receive_halted(true);
    assert!(
        ns_a.is_receive_halted(),
        "INV-7: reused Namespace must alias the exact live NamespaceState"
    );

    let downgrade_err = reg
        .reuse_or_open_namespace_with_mode_sync(
            &repo_client,
            &reg_e2ee,
            &ws,
            &WorkspaceSecurityMode::Plaintext,
            None,
            false,
        )
        .err()
        .expect("Encrypted -> Plaintext downgrade must fail closed");
    assert_eq!(downgrade_err.kind, PortErrorKind::Forbidden);
    assert_eq!(downgrade_err.message, "e2ee_workspace_locked");

    let gen_before = reg.generation_of(&ws);
    reg.evict(&ws);
    assert_ne!(
        reg.generation_of(&ws),
        gen_before,
        "evict must bump generation fence"
    );
    assert!(reg.get(&ws).is_none());

    // 2. Runtime-level concurrent `attach_workspace` + `ensure_s1_s2_workspace` serialization
    //    + Today + DocBridge reuse preserving `KeyringHoldReceiving` delivery to `session_sync`.
    let e2ee = Arc::new(MutableModeE2ee::new());
    e2ee.set_encrypted_unlocked(&ws, &genesis);
    let profile = test_profile(true);
    let runtime = Arc::new(LodyClientRuntime::new(
        Arc::clone(&repo_client),
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-inv7".to_string(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    let dir = temp_dir("inv7-rt");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    // First attach enters Degraded due to injected ConfigureRemote error, then concurrent
    // attach + ensure_s1_s2_workspace (promotion) serialize cleanly without orphaning.
    fail_configure.store(true, Ordering::Release);
    assert!(runtime.attach_workspace(&ws, None).await.is_err());
    fail_configure.store(false, Ordering::Release);

    let (r1, r2, r3) = tokio::join!(
        runtime.attach_workspace(&ws, None),
        runtime.ensure_s1_s2_workspace(&ws),
        runtime.open_namespace(&ws),
    );
    assert!(r1.is_ok(), "attach_workspace failed: {r1:?}");
    let (_, ns_s2, _, sess_coord) = r2.expect("ensure_s1_s2_workspace");
    let ns_open = r3.expect("open_namespace");
    // Dropping any pre-promotion handle acquired concurrently before `attach_workspace` upgraded
    // `remote_id: None -> Some("default")` must NOT sever the promoted live slot in `RepoClient`.
    drop(ns_open);
    let ns_post_attach = runtime
        .open_namespace(&ws)
        .await
        .expect("open_namespace post-attach");

    // Touch DocBridge + RepoTodayMetaStore + MetaSessionTitleResolver on the SAME workspace!
    let _sub = runtime
        .lody_doc_bridge()
        .subscribe_updates(&format!("ws::{}::today-unit-doc", ws.0))
        .await
        .expect("doc_bridge subscribe_updates");
    let today_meta =
        RepoTodayMetaStore::new(Arc::clone(&repo_client), tokio::runtime::Handle::current());
    today_meta.attach_e2ee_engine(Some(Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>));
    today_meta.attach_runtime(&runtime);
    let _dates = today_meta.list_dates(&ws.0, "user-inv7");
    let d = parse_today_date("2026-12-20").expect("today date");
    let _is_reg = today_meta.is_registered(&ws.0, "user-inv7", &d);

    let title_resolver =
        MetaSessionTitleResolver::new(Arc::clone(&repo_client), tokio::runtime::Handle::current());
    title_resolver.attach_runtime(&runtime);
    let _title = title_resolver.resolve_session_title(&ws.0, "s-nonexistent");
    let _member = title_resolver.resolve_member_name(&ws.0, "user-inv7");

    // Trigger real `KeyringHoldReceiving` through `RepoClient::raw_call`. If ANY caller had
    // opened & dropped a temporary `Namespace`, `RepoClient::session.namespaces[ws]` would
    // hold a dead `Weak` and `sess_coord.namespace().is_receive_halted()` would stay `false`!
    assert!(!sess_coord.namespace().is_receive_halted());
    repo_client
        .raw_call(ClientRequest::KeyringHoldReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("KeyringHoldReceiving");
    assert!(
        sess_coord.namespace().is_receive_halted(),
        "INV-7: live session_sync Namespace MUST receive KeyringHoldReceiving after concurrent attach, DocBridge, and Today calls"
    );
    assert!(
        ns_s2.is_receive_halted() && ns_post_attach.is_receive_halted(),
        "INV-7: all post-promotion runtime handles must share the single live NamespaceState"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `INV-8`: `resolve_promoted_mq_turn_identity` MUST unconditionally mint `queue-resend:{base_id}`
/// when `paused == true`, including double-paused `"queue-resend:draft" -> "queue-resend:queue-resend:draft"`.
#[tokio::test]
async fn inv8_resolve_promoted_mq_turn_identity_unconditionally_mints_nested_queue_resend() {
    let (client_io, _server_io) = duplex(8 * 1024);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let profile = test_profile(false);
    let ws = WorkspaceId("ws-inv8".to_string());
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile,
            user_id: "user-inv8".to_string(),
        }),
        Arc::new(TestBridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );

    let root = json!({ "mq": [], "history": [], "humanInputReceipts": {} });
    let cfg = json!({ "prompt": "retry me" });

    // Single pause: `draft` -> `queue-resend:draft`.
    let paused_once = json!({
        "userTurnId": "draft",
        "paused": true,
        "userId": "user-inv8",
        "acpSessionConfig": cfg,
    });
    let id1 = resolve_promoted_mq_turn_identity(
        &runtime,
        &ws,
        &root,
        &paused_once,
        "draft",
        false,
        &cfg,
        &cfg,
        1_760_000_000_100,
    )
    .await
    .expect("first pause identity");
    assert_eq!(id1.turn_id, "queue-resend:draft");

    // Double pause: `queue-resend:draft` + `paused: true` -> `queue-resend:queue-resend:draft`.
    let paused_twice = json!({
        "userTurnId": "queue-resend:draft",
        "paused": true,
        "userId": "user-inv8",
        "acpSessionConfig": cfg,
    });
    let id2 = resolve_promoted_mq_turn_identity(
        &runtime,
        &ws,
        &root,
        &paused_twice,
        "queue-resend:draft",
        false,
        &cfg,
        &cfg,
        1_760_000_000_200,
    )
    .await
    .expect("double pause identity");
    assert_eq!(
        id2.turn_id, "queue-resend:queue-resend:draft",
        "INV-8: double-paused queue-resend item must unconditionally mint a fresh nested queue-resend: ID"
    );

    // Unpaused `queue-resend:draft` keeps its ID unchanged.
    let unpaused_resend = json!({
        "userTurnId": "queue-resend:draft",
        "paused": false,
        "userId": "user-inv8",
        "acpSessionConfig": cfg,
    });
    let id3 = resolve_promoted_mq_turn_identity(
        &runtime,
        &ws,
        &root,
        &unpaused_resend,
        "queue-resend:draft",
        false,
        &cfg,
        &cfg,
        1_760_000_000_300,
    )
    .await
    .expect("unpaused resend identity");
    assert_eq!(id3.turn_id, "queue-resend:draft");
}

/// `INV-6` P1-2: Loro `manageMessageQueue` strict `:s:<sid>` pull `Forbidden("workspace_read_only")`
/// (non-`e2ee_*` prefix) MUST return structured `ManageMessageQueueResult { state: Rejected }`
/// instead of leaking raw `Err(Forbidden)`.
#[tokio::test]
async fn inv6_p1_2_loro_manage_message_queue_non_e2ee_forbidden_pull_returns_rejected() {
    let ws = WorkspaceId("ws-inv6-p1-2".to_string());
    let sid = SessionId("92222222-2222-4222-8222-222222222201".to_string());
    let doc_id = session_doc_id(&sid);
    let doc_id_srv = doc_id.clone();
    let sid_srv = sid.0.clone();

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
            let mk = |k: Value, v: Value| FlockEntry {
                key: serde_json::from_value(k).expect("key"),
                value: wire_value_from_json(&v).expect("val"),
            };
            let meta_entries = vec![
                mk(json!(["e", &doc_id_srv]), json!(true)),
                mk(json!(["m", &doc_id_srv, "id"]), json!(&sid_srv)),
                mk(json!(["m", &doc_id_srv, "machineId"]), json!("m-1")),
                mk(json!(["m", &doc_id_srv, "historyBackend"]), json!("loro")),
            ];
            let reply = match env.request {
                ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockEntries {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        entries: meta_entries,
                    },
                },
                ClientRequest::FlockScanPage { .. } => {
                    let entries: Vec<FlockStateEntry> = meta_entries
                        .into_iter()
                        .map(|e| FlockStateEntry {
                            key: e.key,
                            value: e.value,
                            deleted: false,
                        })
                        .collect();
                    let examined_rows = entries.len();
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries,
                                cursor: None,
                                eof: true,
                                examined_rows,
                                examined_bytes: 128,
                            },
                        },
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: wire_value_from_json(&json!({})).expect("wv"),
                    },
                },
                ClientRequest::SyncRooms { ref rooms, .. }
                    if rooms.iter().any(|r| r.id == doc_id_srv) =>
                {
                    ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::CryptoAuthFailed("workspace_read_only".into()),
                    }
                }
                ClientRequest::SyncRooms { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::SyncReport {
                        tx_id: TxId(tx),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                    },
                },
                _ => {
                    tx += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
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

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let profile = test_profile(true);
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext");
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(TestBridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = temp_dir("inv6-p1-2");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    for (action, params) in [
        (
            "remove",
            json!({
                "sessionId": sid.0,
                "action": "remove",
                "itemId": "q-1"
            }),
        ),
        (
            "send",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "userId": "user-1",
                "action": "send",
                "itemId": "q-1"
            }),
        ),
    ] {
        let raw = runtime
            .runtime_call(Some(&ws), "manageMessageQueue", params)
            .await
            .unwrap_or_else(|e| {
                panic!("manageMessageQueue({action}) must not leak raw Forbidden: {e:?}")
            });
        let parsed: ManageMessageQueueResult = serde_json::from_value(raw).expect("decode");
        assert_eq!(
            parsed.state,
            ManageMessageQueueResultState::Rejected,
            "manageMessageQueue({action}) non-e2ee Forbidden pull must return Rejected: {parsed:?}"
        );
        assert_eq!(parsed.reason.as_deref(), Some("workspace_read_only"));
    }

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `INV-6` P1-5: Loro `append_mq_turn_doc_cas` must not append a duplicate `mq` item when
/// `turn_id` is already in `history`, and `meta_indicates_roost_session_busy` detects busy
/// `:meta` status and unhandled foreign `latestUserMsgId`.
#[tokio::test]
async fn inv6_p1_5_loro_send_turn_meta_busy_and_history_duplicate_id_guard() {
    // 1. `meta_indicates_roost_session_busy` checks.
    let mut busy_status = BTreeMap::new();
    busy_status.insert("status".to_string(), json!({ "type": "working" }));
    assert!(meta_indicates_roost_session_busy(&busy_status, "u-new"));

    let mut unhandled_foreign = BTreeMap::new();
    unhandled_foreign.insert("status".to_string(), json!({ "type": "idle" }));
    unhandled_foreign.insert("latestUserMsgId".to_string(), json!("u-other"));
    assert!(meta_indicates_roost_session_busy(
        &unhandled_foreign,
        "u-new"
    ));

    let mut settled_foreign = unhandled_foreign.clone();
    settled_foreign.insert("lastHandledUserMsgId".to_string(), json!("u-other"));
    assert!(!meta_indicates_roost_session_busy(
        &settled_foreign,
        "u-new"
    ));
    assert!(!meta_indicates_roost_session_busy(
        &unhandled_foreign,
        "u-other"
    ));

    // 2. `append_mq_turn_doc_cas` when `turn_id` is already promoted into `history`.
    let doc_state = Arc::new(Mutex::new(json!({
        "meta": { "queuePaused": false },
        "history": [{
            "id": "u-promoted",
            "role": "user",
            "status": "pending",
            "items": [{ "type": "text", "text": "hello" }]
        }],
        "mq": [],
        "humanInputReceipts": { "u-promoted": { "userId": "user-1" } }
    })));
    let patch_calls = Arc::new(AtomicUsize::new(0));
    let doc_srv = Arc::clone(&doc_state);
    let calls_srv = Arc::clone(&patch_calls);
    let (client_io, server_io) = duplex(64 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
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
            let reply = match env.request {
                ClientRequest::DocRead { .. } => {
                    let wv: WireValue = serde_json::from_value(doc_srv.lock().clone()).expect("wv");
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            value: wv,
                        },
                    }
                }
                ClientRequest::DocApplyPatch { .. } => {
                    calls_srv.fetch_add(1, Ordering::SeqCst);
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(2),
                            room_tx_id: TxId(2),
                        },
                    }
                }
                _ => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                    },
                },
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
            {
                break;
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-inv6-p1-5".to_string());
    let sid = SessionId("92222222-2222-4222-8222-222222222205".to_string());
    let profile = test_profile(false);
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin");
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(TestBridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = temp_dir("inv6-p1-5");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start");
    let ns = runtime.open_namespace(&ws).await.expect("open ns");
    let doc = session_doc(&ns, &sid);
    let mq_item = json!({
        "userTurnId": "u-promoted",
        "operationId": "queue:u-promoted",
        "userId": "user-1",
        "task": "hello",
        "acpSessionConfig": { "prompt": "hello" }
    });
    let out = append_mq_turn_doc_cas(&runtime, &ws, &doc, "u-promoted", "user-1", &mq_item)
        .await
        .expect("idempotent retry when already in history");
    assert_eq!(
        patch_calls.load(Ordering::SeqCst),
        0,
        "INV-6 P1-5: retrying explicit turn_id already in history+receipts must emit 0 mq patches"
    );
    assert!(out.doc["mq"].as_array().expect("mq").is_empty());
    assert!(!out.had_items_ahead);
    assert!(
        !out.had_pending,
        "self turn in history must not cause had_pending=true"
    );
    assert!(out.already_in_history);
    assert!(
        !out.history_terminal_or_superseded,
        "pending sole history entry is not terminal or superseded"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `INV-6` P1-4: Loro `createSession` with `initial_turn_id` on a Degraded online remote MUST
/// withhold `:meta` publish (0 `:meta` batch writes) and return `CreateSessionResult::Unknown`.
#[tokio::test]
async fn inv6_p1_4_loro_create_session_degraded_withholds_meta_and_returns_unknown() {
    let ws = WorkspaceId("ws-inv6-p1-4-deg".to_string());
    let meta_batches = Arc::new(AtomicUsize::new(0));
    let meta_batches_srv = Arc::clone(&meta_batches);
    let ws_srv = ws.0.clone();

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
            let mk = |k: Value, v: Value| FlockEntry {
                key: serde_json::from_value(k).expect("key"),
                value: wire_value_from_json(&v).expect("val"),
            };
            let machine_meta = vec![
                mk(json!(["e", "machine-m-1"]), json!(true)),
                mk(json!(["m", "machine-m-1", "id"]), json!("m-1")),
                mk(json!(["m", "machine-m-1", "online"]), json!(true)),
                mk(
                    json!(["m", "machine-m-1", "protocolCapabilities"]),
                    json!({ "sessionHistory": 1 }),
                ),
            ];
            let machine_flock_id = format!("{ws_srv}:mf:m-1");
            let machine_rows = vec![mk(
                json!(["agentConfig", "cfg-1"]),
                json!({
                    "id": "cfg-1",
                    "name": "Claude",
                    "enabled": true,
                    "machineId": "m-1",
                    "cliType": "builtin",
                    "agentType": "claude-code"
                }),
            )];
            let reply = match env.request {
                ClientRequest::ConfigureRemote { .. } => ServerMessage::Err {
                    req_id: env.req_id,
                    error: RepoError::Storage("degraded_remote".into()),
                },
                ClientRequest::FlockScan { ref room, .. } => {
                    let entries = if room.id == machine_flock_id {
                        machine_rows
                    } else {
                        machine_meta
                    };
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            entries,
                        },
                    }
                }
                ClientRequest::FlockScanPage { ref room, .. } => {
                    let src = if room.id == machine_flock_id {
                        machine_rows
                    } else {
                        machine_meta
                    };
                    let entries: Vec<FlockStateEntry> = src
                        .into_iter()
                        .map(|e| FlockStateEntry {
                            key: e.key,
                            value: e.value,
                            deleted: false,
                        })
                        .collect();
                    let examined_rows = entries.len();
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries,
                                cursor: None,
                                eof: true,
                                examined_rows,
                                examined_bytes: 128,
                            },
                        },
                    }
                }
                ClientRequest::FlockBatch { ref room, .. } => {
                    if *room == RoomKey::meta() {
                        meta_batches_srv.fetch_add(1, Ordering::SeqCst);
                    }
                    tx += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                        },
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: wire_value_from_json(&json!({})).expect("wv"),
                    },
                },
                ClientRequest::SyncRooms { .. } => ServerMessage::Err {
                    req_id: env.req_id,
                    error: RepoError::Suspended {},
                },
                _ => {
                    tx += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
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

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let profile = test_profile(true);
    let e2ee = Arc::new(MutableModeE2ee::new());
    e2ee.set_encrypted_unlocked(&ws, &"cc".repeat(32));
    e2ee.degrade_content_grant.store(true, Ordering::Release);
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = temp_dir("inv6-p1-4-deg");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    // Attach with transient `content_grant` failure -> real `WorkspaceRemoteState::Degraded`.
    drop(
        runtime
            .attach_workspace(&ws, None)
            .await
            .expect("degraded encrypted attach succeeds locally"),
    );
    assert!(
        !runtime.namespace_has_remote(&ws),
        "workspace must be Degraded (remote_configured == false)"
    );

    let raw = runtime
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "machineId": "m-1",
                "agentConfigId": "cfg-1",
                "title": "Degraded Loro Session",
                "text": "initial prompt on degraded remote"
            }),
        )
        .await
        .expect("createSession degraded must return structured Unknown");
    let parsed: CreateSessionResult = serde_json::from_value(raw).expect("decode createSession");
    assert!(
        matches!(parsed, CreateSessionResult::Unknown { session: Some(_) }),
        "INV-6 P1-4: degraded Loro createSession with initial prompt must return Unknown {{ session: Some(..) }}, got {parsed:?}"
    );
    assert_eq!(
        meta_batches.load(Ordering::SeqCst),
        0,
        "INV-6 P1-4: degraded Loro createSession MUST withhold :meta publish when [doc] cannot confirm"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#591` P0-1 (`INV-7`): `Plaintext -> Encrypted` pin upgrade during `.await` MUST fail closed
/// with `Forbidden("e2ee_workspace_locked")` under `entries.write()` and right before
/// `configure_workspace_remote` — NEVER opening an unencrypted `Namespace` or plaintext bucket.
#[tokio::test]
async fn inv7_r2_p0_1_plaintext_to_encrypted_toctou_fails_closed_before_open_and_remote() {
    let (client_io, server_io) = duplex(64 * 1024);
    let configure_calls = Arc::new(AtomicUsize::new(0));
    let cfg_srv = Arc::clone(&configure_calls);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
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
            if matches!(env.request, ClientRequest::ConfigureRemote { .. }) {
                cfg_srv.fetch_add(1, Ordering::SeqCst);
            }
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

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-r2-p0-1".to_string());
    let genesis = "ab".repeat(32);

    // 1. Direct registry TOCTOU: live engine is Encrypted, caller passes stale Plaintext.
    let reg = WorkspaceNamespaceRegistry::new();
    let e2ee = Arc::new(MutableModeE2ee::new());
    e2ee.set_encrypted_unlocked(&ws, &genesis);
    let err = reg
        .reuse_or_open_namespace_with_mode_sync(
            &repo_client,
            e2ee.as_ref(),
            &ws,
            &WorkspaceSecurityMode::Plaintext,
            None,
            false,
        )
        .err()
        .expect("stale Plaintext against live Encrypted mode must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "e2ee_workspace_locked");
    assert!(
        reg.get(&ws).is_none(),
        "must not register unencrypted Namespace"
    );

    let lock = reg.attach_lock_for(&ws);
    let guard = lock.lock().await;
    let err_ens = reg
        .ensure_or_upgrade_namespace_locked(
            &guard,
            &repo_client,
            e2ee.as_ref(),
            &ws,
            &WorkspaceSecurityMode::Plaintext,
            None,
            false,
        )
        .err()
        .expect("ensure_or_upgrade_namespace_locked must fail closed on stale Plaintext");
    assert_eq!(err_ens.kind, PortErrorKind::Forbidden);
    assert_eq!(err_ens.message, "e2ee_workspace_locked");
    assert!(reg.get(&ws).is_none());
    drop(guard);

    // 2. Runtime `attach_workspace` TOCTOU: `Plaintext -> Encrypted` pin upgrade fires inside
    //    `current_user_id().await` between `enforce_workspace_gate` and namespace open / remote config.
    struct UpgradeDuringUserIdBackend {
        profile: ServerProfile,
        e2ee: Arc<MutableModeE2ee>,
        ws: WorkspaceId,
        genesis: String,
    }
    #[async_trait]
    impl AuthAndAccessPort for UpgradeDuringUserIdBackend {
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
            self.e2ee.set_encrypted_unlocked(&self.ws, &self.genesis);
            Ok(Some(UserId("user-toctou".to_string())))
        }
    }
    #[async_trait]
    impl StreamsTokenPort for UpgradeDuringUserIdBackend {
        async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Ok(StreamsSyncToken {
                token: "streams-tok".to_string(),
                sync_url: "https://streams.test.local".to_string(),
                expires_at_epoch_ms: 9_999_999_999_999,
            })
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            ws: &WorkspaceId,
            _: &str,
        ) -> PortResult<StreamsSyncToken> {
            self.mint_streams_sync_token(ws).await
        }
    }
    impl LodyControlBackend for UpgradeDuringUserIdBackend {
        fn profile(&self) -> &ServerProfile {
            &self.profile
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }

    let rt_e2ee = Arc::new(MutableModeE2ee::new());
    rt_e2ee
        .verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("initial Plaintext pin");
    let profile = test_profile(true);
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(UpgradeDuringUserIdBackend {
            profile: profile.clone(),
            e2ee: Arc::clone(&rt_e2ee),
            ws: ws.clone(),
            genesis: genesis.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&rt_e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = temp_dir("r2-p0-1");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");

    let attach_err = runtime.attach_workspace(&ws, None).await.expect_err(
        "attach_workspace must fail closed when pin upgraded Plaintext->Encrypted mid-await",
    );
    assert_eq!(attach_err.kind, PortErrorKind::Forbidden);
    assert_eq!(attach_err.message, "e2ee_workspace_locked");
    assert_eq!(
        configure_calls.load(Ordering::SeqCst),
        0,
        "P0-1: ConfigureRemote must NEVER run with stale Plaintext bucket after Encrypted pin upgrade"
    );
    assert!(
        runtime.get_s2_workspace(&ws).is_none(),
        "P0-1: no session_sync coordinator may be bound to an unencrypted Namespace"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#591` P0-2 (`INV-7`): Synchronous `evict_workspace(Revoked)` firing during `attach_workspace`'s
/// `configure_workspace_remote` MUST abort commit atomically under `lifecycle_commit_lock` without
/// resurrecting `workspaces`, `catalog_sync`, or `session_sync`, and MUST allow `DropNamespace`.
#[tokio::test]
async fn inv7_r2_p0_2_evict_workspace_revoked_during_attach_commit_never_resurrects() {
    let (client_io, server_io) = duplex(64 * 1024);
    let ws = WorkspaceId("ws-r2-p0-2".to_string());
    let genesis = "cd".repeat(32);
    let e2ee = Arc::new(MutableModeE2ee::new());
    e2ee.set_encrypted_unlocked(&ws, &genesis);
    let drop_ns_calls = Arc::new(AtomicUsize::new(0));
    let drop_srv = Arc::clone(&drop_ns_calls);
    let e2ee_srv = Arc::clone(&e2ee);
    let ws_srv = ws.clone();
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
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
            match env.request {
                ClientRequest::ConfigureRemote { .. } => {
                    e2ee_srv.emit_revoked(&ws_srv);
                }
                ClientRequest::DropNamespace { .. } => {
                    drop_srv.fetch_add(1, Ordering::SeqCst);
                }
                _ => {}
            }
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

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let profile = test_profile(true);
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-p0-2".to_string(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = temp_dir("r2-p0-2");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");

    let err = runtime
        .attach_workspace(&ws, None)
        .await
        .expect_err("attach_workspace must abort with Conflict after concurrent Revoked eviction");
    assert_eq!(err.kind, PortErrorKind::Conflict);
    assert!(
        !runtime.namespace_has_remote(&ws),
        "P0-2: revoked workspace must not be resurrected as attached"
    );
    assert!(
        runtime.get_s2_workspace(&ws).is_none(),
        "P0-2: session_sync must not pin zombie Namespace after Revoked"
    );
    tokio::task::yield_now().await;
    assert!(
        drop_ns_calls.load(Ordering::SeqCst) >= 1,
        "P0-2: Revoked eviction must invoke drop_namespace"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#591` P1-1 (`INV-7`): Pre-attach `reuse_or_open_namespace_sync(None)` caches `remote_id: None`,
/// online `attach_workspace` upgrades to `Some("default")` without downgrading on subsequent
/// transient calls, and `Degraded` attach leaves `remote_id: None` until promotion succeeds.
#[tokio::test]
async fn inv7_r2_p1_1_remote_id_upgrade_on_attach_and_degraded_stays_none() {
    let (client_io, server_io) = duplex(64 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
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

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws_cold = WorkspaceId("ws-r2-p1-1-cold".to_string());
    let ws_deg = WorkspaceId("ws-r2-p1-1-deg".to_string());
    let genesis = "ef".repeat(32);
    let reg = WorkspaceNamespaceRegistry::new();
    let e2ee = Arc::new(MutableModeE2ee::new());
    e2ee.set_encrypted_unlocked(&ws_cold, &genesis);
    e2ee.set_encrypted_unlocked(&ws_deg, &genesis);
    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: genesis.clone(),
    };

    let ns_pre = reg
        .reuse_or_open_namespace_sync(&repo_client, e2ee.as_ref(), &ws_cold, None, false)
        .expect("pre-attach open");
    assert_eq!(reg.get(&ws_cold).expect("entry").remote_id, None);
    ns_pre.set_receive_halted(true);

    let lock = reg.attach_lock_for(&ws_cold);
    let guard = lock.lock().await;
    let (ns_upgraded, replaced) = reg
        .ensure_or_upgrade_namespace_locked(
            &guard,
            &repo_client,
            e2ee.as_ref(),
            &ws_cold,
            &enc_mode,
            Some(DEFAULT_REMOTE_ID.to_string()),
            false,
        )
        .expect("upgrade remote_id");
    drop(guard);
    assert!(
        replaced,
        "P1-1: None -> Some(default) must replace Namespace"
    );
    assert_eq!(
        reg.get(&ws_cold)
            .expect("upgraded entry")
            .remote_id
            .as_deref(),
        Some(DEFAULT_REMOTE_ID)
    );
    assert!(
        ns_upgraded.is_receive_halted(),
        "P1-1: upgraded Namespace must carry live receive_halted flag"
    );

    let ns_reused = reg
        .reuse_or_open_namespace_sync(&repo_client, e2ee.as_ref(), &ws_cold, None, false)
        .expect("reuse after upgrade");
    assert_eq!(
        reg.get(&ws_cold)
            .expect("still default")
            .remote_id
            .as_deref(),
        Some(DEFAULT_REMOTE_ID)
    );
    assert!(ns_reused.is_receive_halted());

    let profile = test_profile(true);
    e2ee.degrade_content_grant.store(true, Ordering::Release);
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-p1-1".to_string(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = temp_dir("r2-p1-1");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    drop(
        runtime
            .attach_workspace(&ws_deg, None)
            .await
            .expect("degraded attach"),
    );
    assert!(!runtime.namespace_has_remote(&ws_deg));
    let deg_sess = runtime.get_s2_workspace(&ws_deg).expect("s2 degraded");
    assert!(
        deg_sess
            .namespace_if_matches(&crate::session_sync_recovery::NamespaceOpenMeta {
                encrypted: true,
                remote_id: None,
            })
            .is_some(),
        "P1-1: Degraded attach must keep NamespaceConfig.remote_id == None"
    );

    e2ee.degrade_content_grant.store(false, Ordering::Release);
    let _ = runtime
        .ensure_s1_workspace(&ws_deg)
        .await
        .expect("promote degraded");
    assert!(runtime.namespace_has_remote(&ws_deg));
    assert!(
        deg_sess
            .namespace_if_matches(&crate::session_sync_recovery::NamespaceOpenMeta {
                encrypted: true,
                remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            })
            .is_some(),
        "P1-1: Degraded promotion must upgrade live session_sync Namespace to remote_id == Some(default)"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#591` P1-2 & P1-3: `is_workspace_receive_halted` releases `ns.read()` BEFORE locking `store`
/// (never inverting canonical `store -> ns` order), and `replace_namespace` atomically swaps `ns`,
/// rotates `namespace_cancel`, and drains tasks under `store -> ns` before respawning observers.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inv7_r2_p1_2_and_p1_3_receive_halted_lock_order_and_replace_namespace_atomicity() {
    let (client_io, server_io) = duplex(64 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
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
            let reply = match env.request {
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: wire_value_from_json(&json!({ "history": [], "mq": [] }))
                            .expect("wv"),
                    },
                },
                ClientRequest::RoostRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: wire_value_from_json(&json!({ "items": [], "hasMore": false }))
                            .expect("wv"),
                    },
                },
                _ => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                    },
                },
            };
            if let Ok(frame) = encode_length_prefixed(&reply)
                && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
            {
                break;
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let ws = WorkspaceId("ws-r2-p1-23".to_string());
    let sid = SessionId("92222222-2222-4222-8222-222222222223".to_string());
    let clock: Arc<dyn lody_ports::ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(crate::event_bus::ClientEventBus::new(
        Arc::clone(&clock),
        64,
    ));
    let e2ee: Arc<dyn ClientE2eeEngine> = Arc::new(PlaintextStubE2eeEngine::new());
    let roles = Arc::new(RwLock::new(BTreeMap::new()));
    let def_role = Arc::new(RwLock::new(crate::port::WorkspaceRolePolicy::ReadWrite));
    let hub = crate::session_sync::SessionSyncHub::new(clock, bus, e2ee, roles, def_role);

    let ns_old = repo_client.namespace(&ws.0, loro_repo_client::NamespaceConfig::default());
    let coord = hub.ensure_workspace_with_meta(
        &ws,
        ns_old.clone(),
        crate::session_sync_recovery::NamespaceOpenMeta {
            encrypted: false,
            remote_id: None,
        },
        None,
        false,
    );
    drop(
        coord
            .open_session(
                OpenSessionParams {
                    session_id: sid.0.clone(),
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await,
    );

    let started = Arc::new(std::sync::Barrier::new(2));
    let started_t = Arc::clone(&started);
    let coord_t = Arc::clone(&coord);
    let store_guard = coord.store.lock();
    let probe = std::thread::spawn(move || {
        started_t.wait();
        coord_t.is_workspace_receive_halted()
    });
    started.wait();
    for _ in 0..32 {
        let mut ns_w = coord.ns.write();
        assert!(!ns_w.0.is_receive_halted());
        ns_w.1.encrypted = false;
        drop(ns_w);
        std::thread::yield_now();
    }
    drop(store_guard);
    assert!(
        !probe
            .join()
            .expect("probe thread finished without deadlock")
    );

    let ns_new = repo_client.namespace(
        &ws.0,
        loro_repo_client::NamespaceConfig {
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            ..Default::default()
        },
    );
    coord.replace_namespace(
        ns_new.clone(),
        crate::session_sync_recovery::NamespaceOpenMeta {
            encrypted: false,
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
        },
        None,
        true,
    );
    ns_old.set_receive_halted(true);
    assert!(!coord.is_ns_receive_halted());
    ns_new.set_receive_halted(true);
    assert!(coord.is_ns_receive_halted());
    assert!(coord.is_workspace_receive_halted());

    coord.abort_all();
    srv.abort();
}

/// `#591` P1-4 (`INV-6` / `INV-8`): Loro non-interrupt `controlTurn(action="steer")` MUST reject
/// positional `idx:0` fallback AND reject concurrent `Stop` (`paused: false -> true`) or
/// `acpSessionConfig` edit during `.await` with `NotApplied` and 0 `DocApplyPatch` mutations.
#[tokio::test]
async fn inv6_r2_p1_4_loro_non_interrupt_steer_cas_rejects_idx_paused_and_cfg_mutation() {
    let ws = WorkspaceId("ws-r2-p1-4".to_string());
    let sid = SessionId("92222222-2222-4222-8222-222222222214".to_string());
    let doc_id = session_doc_id(&sid);

    for scenario in [
        "idx_positional",
        "concurrent_stop_pause",
        "concurrent_cfg_edit",
    ] {
        let read_count = Arc::new(AtomicUsize::new(0));
        let patch_calls = Arc::new(AtomicUsize::new(0));
        let read_srv = Arc::clone(&read_count);
        let patch_srv = Arc::clone(&patch_calls);
        let doc_id_srv = doc_id.clone();
        let scenario_s = scenario.to_string();

        let (client_io, server_io) = duplex(64 * 1024);
        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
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
                let mk_state = |k: Value, v: Value| FlockStateEntry {
                    key: serde_json::from_value(k).expect("k"),
                    value: wire_value_from_json(&v).expect("v"),
                    deleted: false,
                };
                let mk_entry = |k: Value, v: Value| FlockEntry {
                    key: serde_json::from_value(k).expect("k"),
                    value: wire_value_from_json(&v).expect("v"),
                };
                let meta_pairs = vec![
                    (json!(["e", doc_id_srv.clone()]), json!(true)),
                    (json!(["m", doc_id_srv.clone(), "machineId"]), json!("m-1")),
                    (
                        json!(["m", doc_id_srv.clone(), "historyBackend"]),
                        json!("loro"),
                    ),
                ];
                let reply = match env.request {
                    ClientRequest::FlockScan { ref room, .. } if *room == RoomKey::meta() => {
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::FlockEntries {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                entries: meta_pairs
                                    .into_iter()
                                    .map(|(k, v)| mk_entry(k, v))
                                    .collect(),
                            },
                        }
                    }
                    ClientRequest::FlockScanPage { ref room, .. } if *room == RoomKey::meta() => {
                        let entries: Vec<FlockStateEntry> = meta_pairs
                            .into_iter()
                            .map(|(k, v)| mk_state(k, v))
                            .collect();
                        let examined_rows = entries.len();
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::FlockPage {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                page: loro_repo_client::loro_repo_types::FlockReadPage {
                                    entries,
                                    cursor: None,
                                    eof: true,
                                    examined_rows,
                                    examined_bytes: 128,
                                },
                            },
                        }
                    }
                    ClientRequest::DocRead { .. } => {
                        let n = read_srv.fetch_add(1, Ordering::SeqCst);
                        let mq_row = if n == 0 || scenario_s == "idx_positional" {
                            json!({
                                "userTurnId": "u-steer-cas",
                                "operationId": "queue:u-steer-cas",
                                "userId": "user-1",
                                "paused": false,
                                "task": "original prompt",
                                "acpSessionConfig": { "prompt": "original prompt" }
                            })
                        } else if scenario_s == "concurrent_stop_pause" {
                            json!({
                                "userTurnId": "u-steer-cas",
                                "operationId": "queue:u-steer-cas",
                                "userId": "user-1",
                                "paused": true,
                                "task": "original prompt",
                                "acpSessionConfig": { "prompt": "original prompt" }
                            })
                        } else {
                            json!({
                                "userTurnId": "u-steer-cas",
                                "operationId": "queue:u-steer-cas",
                                "userId": "user-1",
                                "paused": false,
                                "task": "edited prompt",
                                "acpSessionConfig": { "prompt": "edited prompt" }
                            })
                        };
                        let doc_val = json!({
                            "meta": { "queuePaused": false },
                            "history": [{
                                "id": "asst-running-1",
                                "role": "assistant",
                                "finished": false
                            }],
                            "mq": [mq_row],
                            "humanInputReceipts": { "u-steer-cas": { "userId": "user-1" } }
                        });
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId((n + 1) as u64),
                                room_tx_id: TxId((n + 1) as u64),
                                value: wire_value_from_json(&doc_val).expect("wv"),
                            },
                        }
                    }
                    ClientRequest::DocApplyPatch { .. } => {
                        patch_srv.fetch_add(1, Ordering::SeqCst);
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(99),
                                room_tx_id: TxId(99),
                            },
                        }
                    }
                    _ => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                        },
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let profile = test_profile(false);
        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
            .expect("pin");
        let runtime = LodyClientRuntime::new(
            repo_client,
            Arc::new(TestBackend {
                profile: profile.clone(),
                user_id: "user-1".to_string(),
            }),
            Arc::new(TestBridge),
            e2ee as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        );
        let dir = temp_dir(&format!("r2-p1-4-{scenario}"));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: Some(ws.clone()),
                read_only_offline: false,
            })
            .await
            .expect("start");

        let msg_id = if scenario == "idx_positional" {
            "idx:0"
        } else {
            "u-steer-cas"
        };
        let raw = runtime
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-1",
                    "action": "steer",
                    "turnId": "asst-running-1",
                    "messageId": msg_id
                }),
            )
            .await
            .expect("controlTurn returns structured NotApplied");
        let parsed: ControlTurnResult =
            serde_json::from_value(raw).expect("decode ControlTurnResult");
        let expected_reason = if scenario == "idx_positional" {
            "message_not_queued"
        } else {
            "steer_unconfirmed"
        };
        assert!(
            matches!(parsed, ControlTurnResult::NotApplied { reason: Some(ref r) } if r == expected_reason),
            "P1-4 ({scenario}): expected NotApplied({expected_reason}), got {parsed:?}"
        );
        assert_eq!(
            patch_calls.load(Ordering::SeqCst),
            0,
            "P1-4 ({scenario}): must emit 0 DocApplyPatch calls on rejected/mutated row"
        );

        drop(runtime.stop().await);
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}

/// `#592` P1-1 (`INV-6`): `createSession` WITHOUT `initial_turn_id` on a Degraded online remote
/// MUST withhold `:meta` publish (0 `:meta` batch writes) and return `CreateSessionResult::Unknown`.
#[tokio::test]
async fn inv6_r2_p1_1_create_session_without_initial_turn_confirms_doc_before_meta() {
    let (client_io, server_io) = duplex(64 * 1024);
    let ws = WorkspaceId("ws-r2-b-p1-1".to_string());
    let meta_batches = Arc::new(AtomicUsize::new(0));
    let meta_batches_srv = Arc::clone(&meta_batches);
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
            let mk = |k: Value, v: Value| FlockEntry {
                key: serde_json::from_value(k).expect("key"),
                value: wire_value_from_json(&v).expect("val"),
            };
            let machine_meta = vec![
                mk(json!(["e", "machine-m-1"]), json!(true)),
                mk(json!(["m", "machine-m-1", "id"]), json!("m-1")),
                mk(json!(["m", "machine-m-1", "online"]), json!(true)),
                mk(
                    json!(["m", "machine-m-1", "protocolCapabilities"]),
                    json!({ "sessionHistory": 1 }),
                ),
            ];
            let machine_flock_id = "ws-r2-b-p1-1:mf:m-1".to_string();
            let machine_rows = vec![mk(
                json!(["agentConfig", "cfg-1"]),
                json!({
                    "id": "cfg-1",
                    "name": "Claude",
                    "enabled": true,
                    "machineId": "m-1",
                    "cliType": "builtin",
                    "agentType": "claude-code"
                }),
            )];
            let reply = match env.request {
                ClientRequest::FlockScan { ref room, .. } => {
                    let entries = if room.id == machine_flock_id {
                        machine_rows
                    } else {
                        machine_meta
                    };
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            entries,
                        },
                    }
                }
                ClientRequest::FlockScanPage { ref room, .. } => {
                    let src = if room.id == machine_flock_id {
                        machine_rows
                    } else {
                        machine_meta
                    };
                    let entries: Vec<FlockStateEntry> = src
                        .into_iter()
                        .map(|e| FlockStateEntry {
                            key: e.key,
                            value: e.value,
                            deleted: false,
                        })
                        .collect();
                    let examined_rows = entries.len();
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries,
                                cursor: None,
                                eof: true,
                                examined_rows,
                                examined_bytes: 128,
                            },
                        },
                    }
                }
                ClientRequest::FlockBatch { ref room, .. } => {
                    if *room == RoomKey::meta() {
                        meta_batches_srv.fetch_add(1, Ordering::SeqCst);
                    }
                    tx += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                        },
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        value: wire_value_from_json(&json!({})).expect("wv"),
                    },
                },
                _ => {
                    tx += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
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

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let profile = test_profile(true);
    let e2ee = Arc::new(MutableModeE2ee::new());
    e2ee.set_encrypted_unlocked(&ws, &"dd".repeat(32));
    e2ee.degrade_content_grant.store(true, Ordering::Release);
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = temp_dir("r2-b-p1-1");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    drop(
        runtime
            .attach_workspace(&ws, None)
            .await
            .expect("degraded attach"),
    );

    let raw = runtime
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "machineId": "m-1",
                "agentConfigId": "cfg-1",
                "title": "Empty Degraded Session"
            }),
        )
        .await
        .expect("empty createSession degraded returns structured Unknown");
    let parsed: CreateSessionResult = serde_json::from_value(raw).expect("decode createSession");
    assert!(
        matches!(parsed, CreateSessionResult::Unknown { session: Some(_) }),
        "Track B P1-1: empty createSession on degraded remote must return Unknown, got {parsed:?}"
    );
    assert_eq!(
        meta_batches.load(Ordering::SeqCst),
        0,
        "Track B P1-1: empty createSession MUST withhold :meta publish when [doc] cannot confirm"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#592` P1-4 (`INV-6` / `#4770`): `loro_mq_write::send_loro_queued_item` MUST recompute
/// `authorship`/`identity`/`e2ee_intent`/`needs_row_rewrite` INSIDE its CAS retry loop so a
/// concurrent `Stop` pausing `mq[0]` before retry mints `queue-resend:{base_id}` instead of
/// reusing the stale canceled `base_id`.
#[tokio::test]
async fn inv6_r2_p1_4_loro_mq_send_recomputes_paused_resend_identity_on_cas_retry() {
    let ws = WorkspaceId("ws-r2-b-p1-4".to_string());
    let sid = SessionId("92222222-2222-4222-8222-222222222244".to_string());
    let doc_id = session_doc_id(&sid);
    let doc_id_srv = doc_id.clone();

    let patch_attempt = Arc::new(AtomicUsize::new(0));
    let committed_ops: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let paused_now = Arc::new(AtomicBool::new(false));
    let patch_srv = Arc::clone(&patch_attempt);
    let ops_srv = Arc::clone(&committed_ops);
    let paused_srv = Arc::clone(&paused_now);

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
            let mk_state = |k: Value, v: Value| FlockStateEntry {
                key: serde_json::from_value(k).expect("k"),
                value: wire_value_from_json(&v).expect("v"),
                deleted: false,
            };
            let mk_entry = |k: Value, v: Value| FlockEntry {
                key: serde_json::from_value(k).expect("k"),
                value: wire_value_from_json(&v).expect("v"),
            };
            let meta_pairs = vec![
                (json!(["e", doc_id_srv.clone()]), json!(true)),
                (json!(["m", doc_id_srv.clone(), "machineId"]), json!("m-1")),
                (
                    json!(["m", doc_id_srv.clone(), "historyBackend"]),
                    json!("loro"),
                ),
            ];
            let reply = match env.request {
                ClientRequest::FlockScan { ref room, .. } if *room == RoomKey::meta() => {
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            entries: meta_pairs
                                .into_iter()
                                .map(|(k, v)| mk_entry(k, v))
                                .collect(),
                        },
                    }
                }
                ClientRequest::FlockScanPage { ref room, .. } if *room == RoomKey::meta() => {
                    let entries: Vec<FlockStateEntry> = meta_pairs
                        .into_iter()
                        .map(|(k, v)| mk_state(k, v))
                        .collect();
                    let examined_rows = entries.len();
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries,
                                cursor: None,
                                eof: true,
                                examined_rows,
                                examined_bytes: 128,
                            },
                        },
                    }
                }
                ClientRequest::DocRead { .. } => {
                    let is_paused = paused_srv.load(Ordering::Acquire);
                    let doc_val = json!({
                        "meta": { "queuePaused": is_paused },
                        "history": [],
                        "mq": [{
                            "userTurnId": "u-cas-stop",
                            "operationId": "queue:u-cas-stop",
                            "userId": "user-1",
                            "paused": is_paused,
                            "task": "hello cas",
                            "acpSessionConfig": { "prompt": "hello cas" }
                        }],
                        "humanInputReceipts": { "u-cas-stop": { "userId": "user-1" } }
                    });
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            value: wire_value_from_json(&doc_val).expect("wv"),
                        },
                    }
                }
                ClientRequest::DocApplyPatch { patch, .. } => {
                    let attempt = patch_srv.fetch_add(1, Ordering::SeqCst);
                    if attempt == 0 {
                        paused_srv.store(true, Ordering::Release);
                        tx += 1;
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::PreconditionFailed {
                                expected: TxId(tx - 1),
                                actual: TxId(tx),
                            },
                        }
                    } else {
                        let ops_json = serde_json::to_value(patch).expect("patch json");
                        if let Some(arr) = ops_json.as_array() {
                            *ops_srv.lock() = arr.clone();
                        }
                        tx += 1;
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(tx),
                                room_tx_id: TxId(tx),
                            },
                        }
                    }
                }
                _ => {
                    tx += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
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

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let profile = test_profile(false);
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin");
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(TestBridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = temp_dir("r2-b-p1-4");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start");

    let raw = runtime
        .runtime_call(
            Some(&ws),
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "userId": "user-1",
                "action": "send",
                "itemId": "u-cas-stop"
            }),
        )
        .await
        .expect("manageMessageQueue(send) succeeds on CAS retry");
    let parsed: ManageMessageQueueResult = serde_json::from_value(raw).expect("decode mq res");
    assert_eq!(parsed.state, ManageMessageQueueResultState::Ok);
    assert_eq!(
        patch_attempt.load(Ordering::SeqCst),
        2,
        "must retry once after CAS conflict"
    );
    let ops = committed_ops.lock().clone();
    assert!(
        ops.iter().any(|op| {
            op["op"] == "set"
                && op["path"] == json!(["mq", 0, "userTurnId"])
                && op["value"] == json!("queue-resend:u-cas-stop")
        }),
        "Track B P1-4: CAS retry after concurrent Stop MUST rotate userTurnId to queue-resend:u-cas-stop, ops={ops:?}"
    );
    assert!(
        ops.iter().any(|op| {
            op["op"] == "set"
                && op["path"] == json!(["mq", 0, "operationId"])
                && op["value"] == json!("queue:queue-resend:u-cas-stop")
        }),
        "Track B P1-4: CAS retry MUST rotate operationId to queue:queue-resend:u-cas-stop, ops={ops:?}"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#592` P1-5a: `meta_indicates_roost_session_busy` MUST return `true` for `"initializing"`,
/// `"requestPermission"`, and unhandled `processingUserMsgId` (and `false` when handled or self).
#[test]
fn inv6_r2_p1_5_meta_indicates_busy_covers_initializing_permission_and_processing_id() {
    let mut m_init = BTreeMap::new();
    m_init.insert(
        "status".to_string(),
        json!({ "type": "initializing", "stage": "acp" }),
    );
    assert!(meta_indicates_roost_session_busy(&m_init, "u-new"));

    let mut m_perm = BTreeMap::new();
    m_perm.insert("status".to_string(), json!({ "type": "requestPermission" }));
    assert!(meta_indicates_roost_session_busy(&m_perm, "u-new"));

    let mut m_proc = BTreeMap::new();
    m_proc.insert("status".to_string(), json!({ "type": "idle" }));
    m_proc.insert("processingUserMsgId".to_string(), json!("u-other"));
    assert!(meta_indicates_roost_session_busy(&m_proc, "u-new"));
    assert!(
        !meta_indicates_roost_session_busy(&m_proc, "u-other"),
        "self processingUserMsgId must not self-block"
    );

    m_proc.insert("lastHandledUserMsgId".to_string(), json!("u-other"));
    assert!(
        !meta_indicates_roost_session_busy(&m_proc, "u-new"),
        "handled processingUserMsgId must not mark session busy"
    );
}
