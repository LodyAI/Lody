//! Deterministic Round-3 blind-audit (`#598`, `#599`) unit regression tests covering:
//! - `#599` P1-1: `catalog_sync` observer abort & rebind on `Plaintext -> Encrypted` (`true -> true`)
//!   and `Attached -> Degraded` (`true -> false`) `Namespace` swaps
//! - `#599` P1-2: Fenced `open_namespace_with_meta`, `ensure_auth_provider_registered`,
//!   `ensure_s1_workspace` fast path, `attach_namespace_resolver`, and
//!   `reuse_or_open_namespace_sync` under concurrent `evict_workspace` / `detach_workspace` / `stop()`
//! - `#599` P1-3: `LodyExternalDocBridge` pre-attach `remote_id == None`, `Stopped` fail-closed,
//!   and forwarder rebind across `Namespace` replacement
//! - `#599` P1-5: `remove_mq_item_doc_cas` atomically clearing `meta.queuePaused = false` when no
//!   remaining `mq` item has `paused == true`
//! - `#598` P1-1: `plan_mq_mutation` `Reorder` deduplicating duplicate & alias IDs with zero panic.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use async_trait::async_trait;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_projection::{ManageMessageQueueParams, ManageMessageQueueResultState};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, MachineId, PortErrorKind, PortResult, SessionId,
    StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, EncryptionPolicy, FlockReadPage, RpcResult, ServerMessage, TxId,
    WireValue, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{
    ClientOptions, FramedStreamTransport, NamespaceConfig, ReadMode, RepoClient,
};
use parking_lot::{Mutex, RwLock};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};
use tokio::sync::Notify;

use super::loro_steer_write::{
    check_unproven_loro_pending_apply_replay_gate, classify_unproven_pending_apply_replay_meta,
};
use super::roost_steer_write::{
    BranchC2MetaDecision, BranchC2ReceiptAction, ClassifiedSteerRpc, RoostSteerFinish,
    classify_meta_before_branch_c2_promotion, classify_steer_rpc_outcome,
};
use super::roost_write::remove_mq_item_doc_cas;
use super::turns::SaveExtras;
use super::turns_helpers::{
    LoroSendExistingTurn, inspect_loro_existing_user_turn_for_send,
    loro_meta_latest_strictly_later, plan_mq_mutation,
};
use crate::catalog_sync::CatalogSyncHub;
use crate::doc_bridge::ExternalDocBridgePort;
use crate::e2ee::{ClientE2eeEngine, NamespaceResolverHook, PlaintextStubE2eeEngine};
use crate::event_bus::ClientEventBus;
use crate::host_bridge::ClientHostBridge;
use crate::port::{ClientStartConfig, LodyClientPort};
use crate::rooms::{session_doc, wire_value_from_json};
use crate::runtime::{DEFAULT_REMOTE_ID, LodyClientRuntime};
use crate::session_sync_recovery::NamespaceOpenMeta;

struct R3Backend {
    profile: ServerProfile,
    user_id: String,
}

#[async_trait]
impl AuthAndAccessPort for R3Backend {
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
impl StreamsTokenPort for R3Backend {
    async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: "streams-tok-r3".to_string(),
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

impl LodyControlBackend for R3Backend {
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

struct R3Bridge;

#[async_trait]
impl ClientHostBridge for R3Bridge {
    async fn current_auth_token(&self, _: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("host-tok-r3".to_string()))
    }
}

fn r3_profile(with_streams: bool) -> ServerProfile {
    ServerProfile {
        server_id: ServerId("r3-test-server".to_string()),
        server_origin: "https://r3.example.test".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-r3".to_string(),
            control_api_url: "https://r3.example.test/api".to_string(),
            auth_issuer_url: "https://r3.example.test".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: with_streams.then(|| "https://streams.r3.example.test".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

fn r3_temp_dir(label: &str) -> std::path::PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("lody-r3-{label}-{}-{n}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("mkdir");
    dir
}

/// `#598` P1-1: `plan_mq_mutation(Reorder)` MUST deduplicate already-placed original `mq`
/// indices across both exact duplicates (`["u1", "u1"]`) and alias pairs (`["u1", "queue:u1"]`),
/// never panicking on single-item queues and never misordering multi-item queues.
#[test]
fn r3_b_p1_1_manage_mq_reorder_deduplicates_duplicate_and_alias_ids_without_panic() {
    let single_mq = vec![json!({
        "userTurnId": "u1",
        "operationId": "queue:u1",
        "task": "hello"
    })];
    let root_single = json!({ "mq": single_mq.clone() });

    for ordered_ids in [
        vec!["u1".to_string(), "u1".to_string()],
        vec!["u1".to_string(), "queue:u1".to_string()],
        vec![
            "queue:u1".to_string(),
            "u1".to_string(),
            "queue:u1".to_string(),
        ],
    ] {
        let (ops, state, _, _) = plan_mq_mutation(
            &ManageMessageQueueParams::Reorder {
                workspace_id: None,
                session_id: "s1".to_string(),
                ordered_ids,
            },
            &SaveExtras::default(),
            &single_mq,
            1_000,
            &root_single,
        )
        .expect("single-item duplicate reorder must not panic");
        assert_eq!(state, ManageMessageQueueResultState::Ok);
        assert!(ops.is_empty(), "single-item duplicate reorder emits 0 ops");
    }

    let two_mq = vec![
        json!({ "userTurnId": "a", "operationId": "queue:a" }),
        json!({ "userTurnId": "b", "operationId": "queue:b" }),
    ];
    let (ops_two, state_two, _, _) = plan_mq_mutation(
        &ManageMessageQueueParams::Reorder {
            workspace_id: None,
            session_id: "s1".to_string(),
            ordered_ids: vec!["a".to_string(), "a".to_string()],
        },
        &SaveExtras::default(),
        &two_mq,
        1_000,
        &json!({ "mq": two_mq }),
    )
    .expect("two-item duplicate reorder");
    assert_eq!(state_two, ManageMessageQueueResultState::Ok);
    assert!(
        ops_two.is_empty(),
        "duplicate ['a', 'a'] must keep ['a', 'b'] unchanged, got ops={ops_two:?}"
    );

    let three_mq = vec![
        json!({ "userTurnId": "a", "operationId": "queue:a" }),
        json!({ "userTurnId": "b", "operationId": "queue:b" }),
        json!({ "userTurnId": "c", "operationId": "queue:c" }),
    ];
    let (ops_three, state_three, _, _) = plan_mq_mutation(
        &ManageMessageQueueParams::Reorder {
            workspace_id: None,
            session_id: "s1".to_string(),
            ordered_ids: vec![
                "c".to_string(),
                "queue:c".to_string(),
                "a".to_string(),
                "a".to_string(),
                "b".to_string(),
            ],
        },
        &SaveExtras::default(),
        &three_mq,
        1_000,
        &json!({ "mq": three_mq }),
    )
    .expect("three-item duplicate+alias reorder");
    assert_eq!(state_three, ManageMessageQueueResultState::Ok);
    assert_eq!(
        ops_three,
        vec![json!({ "op": "move", "from": ["mq", 2], "to": ["mq", 0] })],
        "expected minimal move placing 'c' at 0 and keeping ['c', 'a', 'b']"
    );
}

/// `#599` P1-1 (`INV-7`): `CatalogSyncHub` & `WorkspaceCatalogCoordinator` MUST abort old
/// observers and rebind onto the new `Namespace` on `Plaintext -> Encrypted` (`true -> true`)
/// AND `Attached -> Degraded` (`true -> false`) swaps, never stranding observers on an orphaned
/// `Plaintext` `Namespace`.
#[tokio::test]
async fn r3_a_p1_1_catalog_sync_rebinds_observers_on_plaintext_to_encrypted_and_true_to_false_swaps()
 {
    let (client_io, server_io) = duplex(256 * 1024);
    let subscribe_policies: Arc<Mutex<Vec<(String, EncryptionPolicy)>>> =
        Arc::new(Mutex::new(Vec::new()));
    let remote_status_subs = Arc::new(AtomicUsize::new(0));
    let policies_srv = Arc::clone(&subscribe_policies);
    let status_subs_srv = Arc::clone(&remote_status_subs);

    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut next_sub = 1u64;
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
                ClientRequest::CreateRoom {
                    room, encryption, ..
                } => {
                    policies_srv
                        .lock()
                        .push((format!("{:?}", room.kind), encryption));
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                        },
                    }
                }
                ClientRequest::FlockSubscribeChanges { .. } => {
                    let sub_id = next_sub;
                    next_sub += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Subscribed {
                            sub_id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            snapshot: WireValue::default(),
                        },
                    }
                }
                ClientRequest::EphemeralSubscribe { .. } => {
                    let sub_id = next_sub;
                    next_sub += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::EphemeralSubscribed {
                            sub_id,
                            entries: Vec::new(),
                        },
                    }
                }
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    status_subs_srv.fetch_add(1, Ordering::SeqCst);
                    let sub_id = next_sub;
                    next_sub += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSubscribed {
                            sub_id,
                            statuses: Vec::new(),
                        },
                    }
                }
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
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
                        tx_id: TxId(1),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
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
    let clock: Arc<dyn lody_ports::ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let hub = CatalogSyncHub::new(Arc::clone(&repo_client), clock, bus);
    let ws = WorkspaceId("ws-r3-cat-rebind".to_string());

    // 1. Initial online Plaintext attach (`remote_configured = true`).
    let ns_plain = repo_client.namespace(
        &ws.0,
        NamespaceConfig {
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            encryption: EncryptionPolicy::Plaintext,
            ..NamespaceConfig::default()
        },
    );
    let meta_plain = NamespaceOpenMeta {
        encrypted: false,
        remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
    };
    let coord = hub.attach_workspace_with_meta(&ws, ns_plain, meta_plain.clone(), true);
    assert_eq!(coord.ns_generation(), 0);
    assert_eq!(coord.namespace_open_meta(), meta_plain);

    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while remote_status_subs.load(Ordering::SeqCst) < 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("initial remote_status observer subscribed");

    // 2. Upgrade `Plaintext -> Encrypted` while keeping `remote_configured = true` (`true -> true`).
    let ns_enc = repo_client.namespace(
        &ws.0,
        NamespaceConfig {
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            encryption: EncryptionPolicy::Encrypted,
            ..NamespaceConfig::default()
        },
    );
    let meta_enc = NamespaceOpenMeta {
        encrypted: true,
        remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
    };
    let coord_enc = hub.attach_workspace_with_meta(&ws, ns_enc, meta_enc.clone(), true);
    assert!(Arc::ptr_eq(&coord, &coord_enc));
    assert_eq!(
        coord.ns_generation(),
        1,
        "Plaintext -> Encrypted true->true swap MUST abort and rebind catalog observers"
    );
    assert_eq!(coord.namespace_open_meta(), meta_enc);

    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while remote_status_subs.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await;
        }
        while !subscribe_policies
            .lock()
            .iter()
            .any(|(_, p)| *p == EncryptionPolicy::Encrypted)
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("encrypted observers rebound on new Encrypted Namespace");

    // 3. Degrade `Attached -> Degraded` (`true -> false`): MUST abort & rebind observers onto
    //    local-only Namespace and NOT re-subscribe remote_status.
    let status_before_degrade = remote_status_subs.load(Ordering::SeqCst);
    let ns_degraded = repo_client.namespace(
        &ws.0,
        NamespaceConfig {
            remote_id: None,
            encryption: EncryptionPolicy::Encrypted,
            ..NamespaceConfig::default()
        },
    );
    let meta_degraded = NamespaceOpenMeta {
        encrypted: true,
        remote_id: None,
    };
    let coord_deg = hub.attach_workspace_with_meta(&ws, ns_degraded, meta_degraded.clone(), false);
    assert!(Arc::ptr_eq(&coord, &coord_deg));
    assert_eq!(
        coord.ns_generation(),
        2,
        "Attached -> Degraded true->false flip MUST abort and rebind catalog observers"
    );
    assert_eq!(coord.namespace_open_meta(), meta_degraded);
    assert_eq!(
        remote_status_subs.load(Ordering::SeqCst),
        status_before_degrade,
        "degraded (remote_configured=false) coordinator must not spawn remote_status observer"
    );

    hub.stop_all();
    srv.abort();
}

struct BarrierE2eeEngine {
    modes: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    entered_gate: Arc<Notify>,
    release_gate: Arc<Notify>,
    gate_armed: AtomicBool,
    resolver: RwLock<Option<NamespaceResolverHook>>,
}

impl BarrierE2eeEngine {
    fn new(entered_gate: Arc<Notify>, release_gate: Arc<Notify>) -> Self {
        Self {
            modes: RwLock::new(BTreeMap::new()),
            entered_gate,
            release_gate,
            gate_armed: AtomicBool::new(false),
            resolver: RwLock::new(None),
        }
    }

    fn set_mode(&self, ws: &WorkspaceId, mode: WorkspaceSecurityMode) {
        self.modes.write().insert(ws.clone(), mode);
    }

    fn arm_gate(&self, armed: bool) {
        self.gate_armed.store(armed, Ordering::SeqCst);
    }

    fn invoke_resolver(
        &self,
        ws: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<loro_repo_client::Namespace> {
        let cb = self
            .resolver
            .read()
            .clone()
            .expect("namespace resolver attached");
        cb(ws, mode, None)
    }
}

#[async_trait]
impl ClientE2eeEngine for BarrierE2eeEngine {
    fn attach_namespace_resolver(&self, resolver: NamespaceResolverHook) {
        *self.resolver.write() = Some(resolver);
    }
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.read().get(workspace_id).cloned()
    }
    fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.modes
            .read()
            .get(workspace_id)
            .cloned()
            .unwrap_or(WorkspaceSecurityMode::Unknown)
    }
    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .write()
            .insert(workspace_id.clone(), mode.clone());
        Ok(())
    }
    async fn seal_outbound_bytes(&self, _: &WorkspaceId, plaintext: &[u8]) -> PortResult<Vec<u8>> {
        Ok(plaintext.to_vec())
    }
    async fn open_inbound_bytes(&self, _: &WorkspaceId, ciphertext: &[u8]) -> PortResult<Vec<u8>> {
        if self.gate_armed.swap(false, Ordering::SeqCst) {
            self.entered_gate.notify_one();
            self.release_gate.notified().await;
        }
        Ok(ciphertext.to_vec())
    }
}

/// `#599` P1-2 (`INV-7`): Unfenced `open_namespace_with_meta`, `ensure_auth_provider_registered`,
/// `ensure_s1_workspace` fast path, `attach_namespace_resolver`, and `reuse_or_open_namespace_sync`
/// MUST NEVER resurrect a `Namespace` or `state.workspaces` entry across concurrent
/// `detach_workspace` / `stop()`.
#[tokio::test]
async fn r3_a_p1_2_fenced_open_namespace_ensure_s1_and_sync_resolvers_reject_eviction_and_stop() {
    let (client_io, server_io) = duplex(256 * 1024);
    let auth_registrations = Arc::new(AtomicUsize::new(0));
    let auth_srv = Arc::clone(&auth_registrations);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut sub_id = 1u64;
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
                ClientRequest::RegisterAuthProvider { .. } => {
                    auth_srv.fetch_add(1, Ordering::SeqCst);
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                        },
                    }
                }
                ClientRequest::FlockSubscribeChanges { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Subscribed {
                            sub_id: id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            snapshot: WireValue::default(),
                        },
                    }
                }
                ClientRequest::EphemeralSubscribe { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::EphemeralSubscribed {
                            sub_id: id,
                            entries: Vec::new(),
                        },
                    }
                }
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSubscribed {
                            sub_id: id,
                            statuses: Vec::new(),
                        },
                    }
                }
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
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
                        tx_id: TxId(1),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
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
    let ws = WorkspaceId("ws-r3-fence".to_string());
    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: "ab".repeat(32),
    };
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let e2ee = Arc::new(BarrierE2eeEngine::new(
        Arc::clone(&entered),
        Arc::clone(&release),
    ));
    e2ee.set_mode(&ws, enc_mode.clone());

    let profile = r3_profile(true);
    let rt = Arc::new(LodyClientRuntime::new(
        repo_client,
        Arc::new(R3Backend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(R3Bridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    let dir = r3_temp_dir("p1-2-fence");
    rt.start(ClientStartConfig {
        server_profile: profile.clone(),
        base_data_dir: dir.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start");

    // First attach `ws` so `ensure_s1_workspace` hits its fast path (`catalog_sync.get_workspace` is Some).
    let _ = rt
        .ensure_s1_workspace(&ws)
        .await
        .expect("initial ensure_s1_workspace");
    let auth_before_race = auth_registrations.load(Ordering::SeqCst);

    // Arm the gate barrier inside `enforce_workspace_gate` (`open_inbound_bytes`), then call
    // `ensure_s1_workspace` fast path and evict via `detach_workspace` while paused mid-gate!
    e2ee.arm_gate(true);
    let rt_task = Arc::clone(&rt);
    let ws_task = ws.clone();
    let task_a = tokio::spawn(async move { rt_task.ensure_s1_workspace(&ws_task).await });
    tokio::time::timeout(std::time::Duration::from_secs(3), entered.notified())
        .await
        .expect("Task A paused in enforce_workspace_gate");

    rt.detach_workspace(&ws).expect("detach during gate");
    assert!(rt.catalog_sync().get_workspace(&ws).is_none());
    release.notify_one();

    let err = task_a
        .await
        .expect("join")
        .err()
        .expect("evicted ensure_s1_workspace MUST fail closed with Conflict");
    assert_eq!(err.kind, PortErrorKind::Conflict);
    assert_eq!(
        auth_registrations.load(Ordering::SeqCst),
        auth_before_race,
        "fenced open_namespace_with_meta must NOT re-register auth after eviction"
    );
    assert!(
        rt.catalog_sync().get_workspace(&ws).is_none(),
        "evicted workspace must not be resurrected in catalog_sync"
    );
    assert!(
        rt.effective_remote_id_for(&ws).is_none(),
        "evicted workspace must not be resurrected in state.workspaces"
    );

    // Now test `stop()` racing `open_namespace` AND sync resolvers after `stop()`.
    e2ee.arm_gate(true);
    let rt_task2 = Arc::clone(&rt);
    let ws_task2 = ws.clone();
    let task_b = tokio::spawn(async move { rt_task2.open_namespace(&ws_task2).await });
    tokio::time::timeout(std::time::Duration::from_secs(3), entered.notified())
        .await
        .expect("Task B paused in enforce_workspace_gate");

    rt.stop().await.expect("stop during open_namespace");
    release.notify_one();

    let err_b = task_b
        .await
        .expect("join")
        .err()
        .expect("open_namespace racing stop() MUST fail closed");
    assert_eq!(err_b.kind, PortErrorKind::Conflict);

    // Sync resolvers MUST reject Stopped with `Unavailable("runtime_stopped")`.
    let sync_err = rt
        .reuse_or_open_namespace_sync(&ws, None)
        .err()
        .expect("reuse_or_open_namespace_sync must reject Stopped");
    assert_eq!(sync_err.kind, PortErrorKind::Unavailable);
    assert_eq!(sync_err.message, "runtime_stopped");

    let e2ee_resolver_err = e2ee
        .invoke_resolver(&ws, &enc_mode)
        .err()
        .expect("attach_namespace_resolver must reject Stopped");
    assert_eq!(e2ee_resolver_err.kind, PortErrorKind::Unavailable);
    assert_eq!(e2ee_resolver_err.message, "runtime_stopped");

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#599` P1-3 (`INV-7`): `LodyExternalDocBridge` MUST open pre-attach namespaces with
/// `remote_id: None` (never `Some("default")`), MUST rebind open forwarders whenever the
/// workspace `Namespace` is replaced (`pre-attach -> Attached`), and MUST fail closed when
/// runtime is `Stopped`.
#[tokio::test]
async fn r3_a_p1_3_doc_bridge_pre_attach_remote_none_stopped_fail_closed_and_rebinds_on_namespace_swap()
 {
    let (client_io, server_io) = duplex(256 * 1024);
    let doc_sub_count = Arc::new(AtomicUsize::new(0));
    let doc_sub_srv = Arc::clone(&doc_sub_count);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut sub_id = 1u64;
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
                ClientRequest::DocSubscribeUpdates { .. } => {
                    doc_sub_srv.fetch_add(1, Ordering::SeqCst);
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Subscribed {
                            sub_id: id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            snapshot: WireValue::default(),
                        },
                    }
                }
                ClientRequest::LoroExportRaw { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::RawBytes {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        bytes_b64: String::new(),
                    },
                },
                ClientRequest::FlockSubscribeChanges { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Subscribed {
                            sub_id: id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            snapshot: WireValue::default(),
                        },
                    }
                }
                ClientRequest::EphemeralSubscribe { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::EphemeralSubscribed {
                            sub_id: id,
                            entries: Vec::new(),
                        },
                    }
                }
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSubscribed {
                            sub_id: id,
                            statuses: Vec::new(),
                        },
                    }
                }
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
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
                        tx_id: TxId(1),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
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
    let ws = WorkspaceId("ws-r3-doc-bridge".to_string());
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin");

    let profile = r3_profile(true);
    let rt = LodyClientRuntime::new(
        repo_client,
        Arc::new(R3Backend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(R3Bridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = r3_temp_dir("p1-3-doc-bridge");

    // 1. Before `start()` (`Stopped`): doc_bridge MUST fail closed with `Unavailable("runtime_stopped")`.
    let stopped_err = rt
        .lody_doc_bridge()
        .open_doc_in_workspace(&ws, "doc-stopped")
        .await
        .expect_err("doc_bridge must fail closed when runtime is Stopped");
    assert_eq!(stopped_err.kind, PortErrorKind::Unavailable);
    assert_eq!(stopped_err.message, "runtime_stopped");

    // 2. Start online WITHOUT attaching `ws`: `open_doc_in_workspace` pre-attach opens with
    //    `remote_id == None` (not `Some("default")`).
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start");
    let _snap = rt
        .lody_doc_bridge()
        .open_doc_in_workspace(&ws, "doc-pre")
        .await
        .expect("pre-attach open_doc_in_workspace");
    assert_eq!(
        rt.effective_remote_id_for(&ws),
        None,
        "pre-attach workspace MUST resolve effective_remote_id_for == None"
    );
    let _rx = rt
        .lody_doc_bridge()
        .subscribe_updates(&format!("ws::{}::doc-pre", ws.0))
        .await
        .expect("subscribe_updates");
    assert_eq!(rt.lody_doc_bridge().workspace_rebind_epoch(&ws), 0);
    assert_eq!(doc_sub_count.load(Ordering::SeqCst), 1);

    // 3. Attach `ws` online -> `Namespace` is replaced (`None -> Some("default")`):
    //    `doc_bridge.rebind_workspace` MUST bump epoch to 1 and re-subscribe forwarder onto the new Namespace!
    rt.attach_workspace(&ws, None)
        .await
        .expect("attach workspace online");
    assert_eq!(
        rt.lody_doc_bridge().workspace_rebind_epoch(&ws),
        1,
        "attach_workspace replacing pre-attach Namespace MUST rebind doc_bridge forwarders exactly once"
    );
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while doc_sub_count.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("rebound doc_bridge forwarder subscribed on new Namespace");

    // 4. After `stop()`: doc_bridge closes open forwarders and fails closed again.
    rt.stop().await.expect("stop");
    let post_stop_err = rt
        .lody_doc_bridge()
        .open_doc_in_workspace(&ws, "doc-post-stop")
        .await
        .expect_err("doc_bridge must fail closed after stop()");
    assert_eq!(post_stop_err.kind, PortErrorKind::Unavailable);
    assert_eq!(post_stop_err.message, "runtime_stopped");

    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#599` P1-5: `remove_mq_item_doc_cas(..., unpause_queue: false)` MUST atomically clear
/// `meta.queuePaused = false` whenever no remaining `mq` item has `paused == true`, while
/// keeping `meta.queuePaused = true` when another paused item remains.
#[tokio::test]
async fn r3_a_p1_5_remove_mq_item_doc_cas_unpauses_queue_when_last_paused_item_removed() {
    let doc_state = Arc::new(Mutex::new(json!({
        "meta": { "sessionId": "s-p1-5", "queuePaused": true },
        "history": [],
        "mq": [
            { "userTurnId": "d1", "operationId": "queue:d1", "paused": true, "task": "first" },
            { "userTurnId": "d2", "operationId": "queue:d2", "paused": true, "task": "second" }
        ]
    })));
    let doc_srv = Arc::clone(&doc_state);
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
            let reply = match env.request {
                ClientRequest::DocRead { .. } => {
                    let wv: WireValue = wire_value_from_json(&doc_srv.lock()).expect("wv");
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            value: wv,
                        },
                    }
                }
                ClientRequest::DocApplyPatch { patch, .. } => {
                    let patch_json = serde_json::to_value(&patch).expect("patch json");
                    let mut st = doc_srv.lock();
                    if let Some(ops) = patch_json.as_array() {
                        for op in ops {
                            if op["op"] == "arr_splice"
                                && op["path"] == json!(["mq"])
                                && let Some(at) = op["at"].as_u64()
                                && let Some(mq) = st["mq"].as_array_mut()
                            {
                                let idx = at as usize;
                                if idx < mq.len() {
                                    mq.remove(idx);
                                }
                            } else if op["op"] == "set"
                                && op["path"] == json!(["meta", "queuePaused"])
                            {
                                st["meta"]["queuePaused"] = op["value"].clone();
                            }
                        }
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
                _ => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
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
    let ws = WorkspaceId("ws-r3-p1-5".to_string());
    let sid = SessionId("99000000-0000-4990-8990-000000000005".to_string());
    let profile = r3_profile(false);
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin");
    let rt = LodyClientRuntime::new(
        repo_client,
        Arc::new(R3Backend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(R3Bridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = r3_temp_dir("p1-5-unpause");
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.clone(),
        initial_workspace_id: Some(ws.clone()),
        read_only_offline: false,
    })
    .await
    .expect("start");
    let ns = rt.open_namespace(&ws).await.expect("open ns");
    let doc = session_doc(&ns, &sid);

    // Removing `d1` while `d2` is still paused keeps `meta.queuePaused = true`.
    let after_first = remove_mq_item_doc_cas(&rt, &ws, &doc, ReadMode::LocalOnly, "d1", false)
        .await
        .expect("remove d1");
    assert_eq!(after_first["mq"].as_array().expect("mq").len(), 1);
    assert_eq!(
        after_first["meta"]["queuePaused"],
        json!(true),
        "remaining paused item d2 must keep queuePaused=true"
    );

    // Removing the last paused item `d2` with `unpause_queue = false` MUST atomically clear
    // `meta.queuePaused = false` so the Roost session is never wedged.
    let after_last = remove_mq_item_doc_cas(&rt, &ws, &doc, ReadMode::LocalOnly, "d2", false)
        .await
        .expect("remove d2");
    assert!(after_last["mq"].as_array().expect("mq").is_empty());
    assert_eq!(
        after_last["meta"]["queuePaused"],
        json!(false),
        "removing last paused mq item MUST clear meta.queuePaused=false"
    );

    drop(rt.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#606` P1-1 (`INV-7`): `reuse_or_open_namespace_sync` MUST clamp caller-supplied
/// `requested_remote_id` through `attached_remote_id` under `lifecycle_commit_lock` so
/// pre-attach, post-detach, and `OfflineLocalOnly` callers NEVER register a `Namespace`
/// with `remote_id == Some("default")`.
#[tokio::test]
async fn r4_a_p1_1_reuse_or_open_namespace_sync_clamps_unattached_detached_and_offline_remote_id() {
    let (client_io, server_io) = duplex(256 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut sub_id = 1u64;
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
                ClientRequest::FlockSubscribeChanges { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Subscribed {
                            sub_id: id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            snapshot: WireValue::default(),
                        },
                    }
                }
                ClientRequest::EphemeralSubscribe { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::EphemeralSubscribed {
                            sub_id: id,
                            entries: Vec::new(),
                        },
                    }
                }
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSubscribed {
                            sub_id: id,
                            statuses: Vec::new(),
                        },
                    }
                }
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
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
                        tx_id: TxId(1),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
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
    let ws = WorkspaceId("ws-r4-p1-1".to_string());
    let profile = r3_profile(true);
    let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    e2ee.verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin");
    let rt = LodyClientRuntime::new(
        repo_client,
        Arc::new(R3Backend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(R3Bridge),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = r3_temp_dir("r4-p1-1-clamp");

    // 1. Online pre-attach: passing `Some("default")` MUST clamp to `None`.
    rt.start(ClientStartConfig {
        server_profile: profile.clone(),
        base_data_dir: dir.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start online");
    let _ns_pre = rt
        .reuse_or_open_namespace_sync(&ws, Some(DEFAULT_REMOTE_ID.to_string()))
        .expect("pre-attach reuse_or_open_namespace_sync");
    assert_eq!(
        rt.registered_namespace_meta(&ws),
        Some(NamespaceOpenMeta {
            encrypted: false,
            remote_id: None,
        }),
        "pre-attach reuse_or_open_namespace_sync must clamp requested remote_id to None"
    );

    // 2. Attach online -> `remote_id == Some("default")`, then detach -> stale `Some("default")`
    //    MUST again clamp to `None`.
    rt.attach_workspace(&ws, None).await.expect("attach online");
    assert_eq!(
        rt.registered_namespace_meta(&ws),
        Some(NamespaceOpenMeta {
            encrypted: false,
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
        })
    );
    rt.detach_workspace(&ws).expect("detach");
    let _ns_post_detach = rt
        .reuse_or_open_namespace_sync(&ws, Some(DEFAULT_REMOTE_ID.to_string()))
        .expect("post-detach reuse_or_open_namespace_sync");
    assert_eq!(
        rt.registered_namespace_meta(&ws),
        Some(NamespaceOpenMeta {
            encrypted: false,
            remote_id: None,
        }),
        "post-detach reuse_or_open_namespace_sync must clamp stale remote_id to None"
    );

    // 3. Restart in `OfflineLocalOnly`: passing `Some("default")` MUST clamp to `None`.
    rt.stop().await.expect("stop");
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.clone(),
        initial_workspace_id: None,
        read_only_offline: true,
    })
    .await
    .expect("start offline");
    let _ns_offline = rt
        .reuse_or_open_namespace_sync(&ws, Some(DEFAULT_REMOTE_ID.to_string()))
        .expect("offline reuse_or_open_namespace_sync");
    assert_eq!(
        rt.registered_namespace_meta(&ws),
        Some(NamespaceOpenMeta {
            encrypted: false,
            remote_id: None,
        }),
        "OfflineLocalOnly reuse_or_open_namespace_sync must clamp requested remote_id to None"
    );

    rt.stop().await.expect("stop");
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

struct UpgradeTrackE2eeEngine {
    modes: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    content_remote_ready: RwLock<BTreeMap<WorkspaceId, bool>>,
}

impl UpgradeTrackE2eeEngine {
    fn new() -> Self {
        Self {
            modes: RwLock::new(BTreeMap::new()),
            content_remote_ready: RwLock::new(BTreeMap::new()),
        }
    }
    fn set_mode(&self, ws: &WorkspaceId, mode: WorkspaceSecurityMode) {
        self.modes.write().insert(ws.clone(), mode);
    }
    fn is_ready(&self, ws: &WorkspaceId) -> bool {
        self.content_remote_ready
            .read()
            .get(ws)
            .copied()
            .unwrap_or(false)
    }
}

#[async_trait]
impl ClientE2eeEngine for UpgradeTrackE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.read().get(workspace_id).cloned()
    }
    fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.modes
            .read()
            .get(workspace_id)
            .cloned()
            .unwrap_or(WorkspaceSecurityMode::Unknown)
    }
    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .write()
            .insert(workspace_id.clone(), mode.clone());
        Ok(())
    }
    async fn seal_outbound_bytes(&self, _: &WorkspaceId, plaintext: &[u8]) -> PortResult<Vec<u8>> {
        Ok(plaintext.to_vec())
    }
    async fn open_inbound_bytes(&self, _: &WorkspaceId, ciphertext: &[u8]) -> PortResult<Vec<u8>> {
        Ok(ciphertext.to_vec())
    }
    fn set_content_remote_ready(&self, workspace_id: &WorkspaceId, ready: bool) {
        self.content_remote_ready
            .write()
            .insert(workspace_id.clone(), ready);
    }
}

/// `#606` P1-2: Upgrading an online workspace `Plaintext -> Encrypted` in BOTH
/// `open_namespace_with_meta` (path a) and `attach_workspace` (path b) MUST open the upgraded
/// `Namespace` with `remote_id: None`, transition `workspaces[ws].remote` to `Degraded`,
/// mark `doc_bridge` degraded & `content_remote_ready = false`, and rebind coordinators with
/// `remote_configured = false` until `configure_workspace_remote` succeeds with `encrypted: true`.
#[tokio::test]
async fn r4_a_p1_2_online_plaintext_to_encrypted_upgrade_degrades_until_remote_reconfigured() {
    let fail_configure_remote = Arc::new(AtomicBool::new(false));
    let configured_encrypted_flags = Arc::new(Mutex::new(Vec::<bool>::new()));
    let fail_srv = Arc::clone(&fail_configure_remote);
    let flags_srv = Arc::clone(&configured_encrypted_flags);

    let (client_io, server_io) = duplex(256 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut sub_id = 1u64;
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
                ClientRequest::ConfigureRemote { remote, .. } => {
                    flags_srv.lock().push(remote.encrypted);
                    if fail_srv.load(Ordering::SeqCst) {
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: loro_repo_client::loro_repo_types::RepoError::Storage(
                                "injected configure_remote failure".to_string(),
                            ),
                        }
                    } else {
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                            },
                        }
                    }
                }
                ClientRequest::FlockSubscribeChanges { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Subscribed {
                            sub_id: id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            snapshot: WireValue::default(),
                        },
                    }
                }
                ClientRequest::EphemeralSubscribe { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::EphemeralSubscribed {
                            sub_id: id,
                            entries: Vec::new(),
                        },
                    }
                }
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSubscribed {
                            sub_id: id,
                            statuses: Vec::new(),
                        },
                    }
                }
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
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
                        tx_id: TxId(1),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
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
    let ws_a = WorkspaceId("ws-r4-p1-2-a".to_string());
    let ws_b = WorkspaceId("ws-r4-p1-2-b".to_string());
    let profile = r3_profile(true);
    let e2ee = Arc::new(UpgradeTrackE2eeEngine::new());
    e2ee.set_mode(&ws_a, WorkspaceSecurityMode::Plaintext);
    e2ee.set_mode(&ws_b, WorkspaceSecurityMode::Plaintext);
    let rt = LodyClientRuntime::new(
        repo_client,
        Arc::new(R3Backend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(R3Bridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    let dir = r3_temp_dir("r4-p1-2-upgrade");
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start");

    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: "aa".repeat(32),
    };

    // --- Path (a): `open_namespace` after online Plaintext -> Encrypted upgrade ---
    rt.attach_workspace(&ws_a, None)
        .await
        .expect("attach ws_a plaintext");
    let (_, _, cat_a, sess_a) = rt.ensure_s1_s2_workspace(&ws_a).await.expect("s1_s2 ws_a");
    assert!(rt.namespace_has_remote(&ws_a));
    assert!(cat_a.is_remote_configured());
    assert!(sess_a.is_remote_configured());
    configured_encrypted_flags.lock().clear();

    // Upgrade mode to Encrypted and call `open_namespace` directly (before `try_promote_degraded_remote`).
    e2ee.set_mode(&ws_a, enc_mode.clone());
    let _ns_a = rt
        .open_namespace(&ws_a)
        .await
        .expect("open_namespace upgrade ws_a");
    assert!(
        !rt.namespace_has_remote(&ws_a),
        "open_namespace Plaintext->Encrypted online MUST transition workspace to Degraded"
    );
    assert_eq!(
        rt.registered_namespace_meta(&ws_a),
        Some(NamespaceOpenMeta {
            encrypted: true,
            remote_id: None,
        }),
        "upgraded Namespace must open with remote_id: None until remote is reconfigured"
    );
    assert!(!cat_a.is_remote_configured());
    assert!(!sess_a.is_remote_configured());
    assert!(!e2ee.is_ready(&ws_a));

    // Next `ensure_s1_workspace` runs `try_promote_degraded_remote` -> reconfigures remote with `encrypted: true`.
    let _ = rt
        .ensure_s1_workspace(&ws_a)
        .await
        .expect("ensure_s1_workspace promotes degraded encrypted ws_a");
    assert!(
        configured_encrypted_flags.lock().contains(&true),
        "try_promote_degraded_remote must reconfigure remote with encrypted=true"
    );
    assert!(rt.namespace_has_remote(&ws_a));
    assert_eq!(
        rt.registered_namespace_meta(&ws_a),
        Some(NamespaceOpenMeta {
            encrypted: true,
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
        })
    );
    assert!(cat_a.is_remote_configured());
    assert!(sess_a.is_remote_configured());
    assert!(e2ee.is_ready(&ws_a));

    // --- Path (b): `attach_workspace(&ws_b, Some(Encrypted))` when `configure_workspace_remote` fails ---
    rt.attach_workspace(&ws_b, None)
        .await
        .expect("attach ws_b plaintext");
    let (_, _, cat_b, sess_b) = rt.ensure_s1_s2_workspace(&ws_b).await.expect("s1_s2 ws_b");
    assert!(rt.namespace_has_remote(&ws_b));
    configured_encrypted_flags.lock().clear();

    fail_configure_remote.store(true, Ordering::SeqCst);
    let attach_err = rt
        .attach_workspace(&ws_b, Some(enc_mode))
        .await
        .expect_err("attach_workspace must surface configure_remote error");
    assert!(!attach_err.message.is_empty());
    assert!(
        !rt.namespace_has_remote(&ws_b),
        "failed encrypted attach_workspace must leave workspace Degraded, NOT wedged Attached on plaintext remote"
    );
    assert_eq!(
        rt.registered_namespace_meta(&ws_b),
        Some(NamespaceOpenMeta {
            encrypted: true,
            remote_id: None,
        })
    );
    assert!(!cat_b.is_remote_configured());
    assert!(!sess_b.is_remote_configured());
    assert!(!e2ee.is_ready(&ws_b));

    // Recovery once `configure_remote` succeeds: `ensure_s1_workspace` promotes cleanly!
    fail_configure_remote.store(false, Ordering::SeqCst);
    let _ = rt
        .ensure_s1_workspace(&ws_b)
        .await
        .expect("promote recovered ws_b");
    assert!(rt.namespace_has_remote(&ws_b));
    assert_eq!(
        rt.registered_namespace_meta(&ws_b),
        Some(NamespaceOpenMeta {
            encrypted: true,
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
        })
    );
    assert!(cat_b.is_remote_configured());
    assert!(sess_b.is_remote_configured());
    assert!(e2ee.is_ready(&ws_b));

    rt.stop().await.expect("stop");
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// `#606` P1-3: `CatalogSyncHub::detach_workspace` / `stop_all` MUST permanently stop the
/// `WorkspaceCatalogCoordinator` so an in-flight RPC holding `Arc<WorkspaceCatalogCoordinator>`
/// cannot spawn leaked machine observer tasks via `reconcile_machine_observers`, `start`, or
/// `replace_namespace` after eviction; same for `WorkspaceSessionCoordinator::abort_all`.
#[tokio::test]
async fn r4_a_p1_3_catalog_and_session_coordinators_never_spawn_observers_after_detach_or_stop() {
    let machine_obs_subscribes = Arc::new(AtomicUsize::new(0));
    let machine_srv = Arc::clone(&machine_obs_subscribes);

    let (client_io, server_io) = duplex(256 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut sub_id = 1u64;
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
                ClientRequest::FlockSubscribeChanges { ref room, .. } => {
                    if room.id.contains(":mf:") {
                        machine_srv.fetch_add(1, Ordering::SeqCst);
                    }
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Subscribed {
                            sub_id: id,
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            snapshot: WireValue::default(),
                        },
                    }
                }
                ClientRequest::EphemeralSubscribe { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::EphemeralSubscribed {
                            sub_id: id,
                            entries: Vec::new(),
                        },
                    }
                }
                ClientRequest::SubscribeRemoteStatus { .. } => {
                    let id = sub_id;
                    sub_id += 1;
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::RemoteStatusSubscribed {
                            sub_id: id,
                            statuses: Vec::new(),
                        },
                    }
                }
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
                            entries: Vec::new(),
                            cursor: None,
                            eof: true,
                            examined_rows: 0,
                            examined_bytes: 0,
                        },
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

    let repo_client = Arc::new(RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    ));
    let clock: Arc<dyn lody_ports::ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bus = Arc::new(ClientEventBus::new(Arc::clone(&clock), 64));
    let hub = CatalogSyncHub::new(Arc::clone(&repo_client), clock, bus);

    let ws1 = WorkspaceId("ws-r4-p1-3-detach".to_string());
    let ws2 = WorkspaceId("ws-r4-p1-3-stopall".to_string());
    let ns1 = repo_client.namespace(
        &ws1.0,
        NamespaceConfig {
            encryption: EncryptionPolicy::Plaintext,
            ..NamespaceConfig::default()
        },
    );
    let ns2 = repo_client.namespace(
        &ws2.0,
        NamespaceConfig {
            encryption: EncryptionPolicy::Plaintext,
            ..NamespaceConfig::default()
        },
    );

    // Hold Arc references across detach_workspace & stop_all (simulating in-flight RPCs).
    let coord1 = hub.attach_workspace(&ws1, ns1.clone(), false);
    let coord2 = hub.attach_workspace(&ws2, ns2.clone(), false);

    // Seed machine presence in `coord1` & `coord2` by calling `commit_and_publish_local`
    // with a machine row or directly through `reconcile_machine_observers` after detach.
    // First confirm legitimate `replace_namespace` (uses `abort_all`, NOT `stop_permanently`)
    // still restarts tasks cleanly!
    coord1.replace_namespace(
        ns1.clone(),
        NamespaceOpenMeta {
            encrypted: false,
            remote_id: None,
        },
        false,
        true,
    );
    let (tasks_after_rebind, _) = coord1.active_task_counts();
    assert!(
        tasks_after_rebind > 0,
        "replace_namespace must remain able to restart tasks on a live coordinator"
    );

    // Now detach `ws1` (calls `stop_permanently`).
    hub.detach_workspace(&ws1);
    assert_eq!(coord1.active_task_counts(), (0, 0));
    let obs_before = machine_obs_subscribes.load(Ordering::SeqCst);

    // Simulate in-flight RPC calling `start`, `replace_namespace`, and
    // `reconcile_machine_observers_with` (with a non-empty tracked machine set!)
    // on the detached `Arc<WorkspaceCatalogCoordinator>`.
    let tracked = std::collections::BTreeSet::from(["m-leaked-1".to_string()]);
    coord1.start(true);
    coord1.replace_namespace(
        ns1,
        NamespaceOpenMeta {
            encrypted: false,
            remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
        },
        true,
        true,
    );
    coord1.reconcile_machine_observers_with(tracked.clone());
    tokio::task::yield_now().await;
    assert_eq!(
        coord1.active_task_counts(),
        (0, 0),
        "permanently stopped catalog coordinator MUST NEVER spawn tasks or machine observers"
    );
    assert_eq!(machine_obs_subscribes.load(Ordering::SeqCst), obs_before);

    // `stop_all` MUST also permanently stop remaining coordinators.
    hub.stop_all();
    assert_eq!(coord2.active_task_counts(), (0, 0));
    coord2.start(true);
    coord2.reconcile_machine_observers_with(tracked);
    tokio::task::yield_now().await;
    assert_eq!(
        coord2.active_task_counts(),
        (0, 0),
        "stop_all must permanently stop every catalog coordinator"
    );
    assert_eq!(machine_obs_subscribes.load(Ordering::SeqCst), obs_before);

    srv.abort();
}

/// `#611` P1-1 & P1-3 (unit): `inspect_loro_existing_user_turn_for_send` MUST fail closed on
/// `delivery_unknown` and preserve `AlreadyInHistoryPendingApply` even when followed by later
/// history/mq turns; `loro_meta_latest_strictly_later` MUST order `history` < `mq` and respect
/// `mq` indices.
#[test]
fn r5_b_p1_1_and_p1_3_loro_inspect_precedence_and_mq_ordering() {
    // (a) `delivery_unknown` followed by later turn `u2` + `:meta.latestUserMsgId = "u2"` MUST
    // fail closed (`AlreadyDeliveryUnknown`), NEVER fail open to `AlreadySettledOrSuperseded`.
    let doc_du = json!({
        "history": [
            { "id": "u_du", "role": "user", "status": "delivery_unknown" },
            { "id": "u2", "role": "user", "status": "handled" },
            { "id": "a2", "role": "assistant", "userTurnId": "u2", "finished": true }
        ],
        "mq": []
    });
    let meta_u2 = BTreeMap::from([("latestUserMsgId".to_string(), json!("u2"))]);
    assert_eq!(
        inspect_loro_existing_user_turn_for_send(&doc_du, &meta_u2, "u_du"),
        LoroSendExistingTurn::AlreadyDeliveryUnknown
    );

    // Same when `delivery_unknown` is recorded in `:meta.steerTurnStatuses` or ledger while
    // `history` still shows `pending_apply` and later turns landed.
    let doc_pa = json!({
        "history": [
            { "id": "u_pa", "role": "user", "status": "pending_apply" },
            { "id": "u2", "role": "user", "status": "prepared" }
        ],
        "mq": [{ "userTurnId": "u3" }]
    });
    let meta_du_status = BTreeMap::from([
        ("latestUserMsgId".to_string(), json!("u2")),
        (
            "steerTurnStatuses".to_string(),
            json!({ "u_pa": "delivery_unknown" }),
        ),
    ]);
    assert_eq!(
        inspect_loro_existing_user_turn_for_send(&doc_pa, &meta_du_status, "u_pa"),
        LoroSendExistingTurn::AlreadyDeliveryUnknown
    );
    let meta_du_ledger = BTreeMap::from([
        ("latestUserMsgId".to_string(), json!("u3")),
        (
            "steerOperationLedger".to_string(),
            json!({ "steer:u_pa": { "delivery": "unknown" } }),
        ),
    ]);
    assert_eq!(
        inspect_loro_existing_user_turn_for_send(&doc_pa, &meta_du_ledger, "u_pa"),
        LoroSendExistingTurn::AlreadyDeliveryUnknown
    );

    // (b) `pending_apply` NOT settled/replied/delivery_unknown MUST return
    // `AlreadyInHistoryPendingApply` even when followed by `u2` / `mq` `u3`.
    assert_eq!(
        inspect_loro_existing_user_turn_for_send(&doc_pa, &meta_u2, "u_pa"),
        LoroSendExistingTurn::AlreadyInHistoryPendingApply
    );
    let meta_u3 = BTreeMap::from([("latestUserMsgId".to_string(), json!("u3"))]);
    assert_eq!(
        inspect_loro_existing_user_turn_for_send(&doc_pa, &meta_u3, "u_pa"),
        LoroSendExistingTurn::AlreadyInHistoryPendingApply
    );

    // Settled or assistant-replied `pending_apply` still short-circuits as settled.
    let doc_pa_replied = json!({
        "history": [
            { "id": "u_pa", "role": "user", "status": "pending_apply" },
            { "id": "a_pa", "role": "assistant", "userTurnId": "u_pa", "finished": true }
        ],
        "mq": []
    });
    assert_eq!(
        inspect_loro_existing_user_turn_for_send(&doc_pa_replied, &meta_u2, "u_pa"),
        LoroSendExistingTurn::AlreadySettledOrSuperseded
    );
    let meta_pa_settled = BTreeMap::from([("lastHandledUserMsgId".to_string(), json!("u_pa"))]);
    assert_eq!(
        inspect_loro_existing_user_turn_for_send(&doc_pa, &meta_pa_settled, "u_pa"),
        LoroSendExistingTurn::AlreadySettledOrSuperseded
    );

    // (c) `loro_meta_latest_strictly_later` orders `history` < `mq` and respects `mq` indices.
    let doc_order = json!({
        "history": [
            { "id": "h0", "role": "user", "status": "pending" },
            { "id": "h1", "role": "user", "status": "pending" }
        ],
        "mq": [
            { "userTurnId": "m0" },
            { "userTurnId": "m1" }
        ]
    });
    let latest_is = |id: &str| BTreeMap::from([("latestUserMsgId".to_string(), json!(id))]);
    assert!(loro_meta_latest_strictly_later(
        &doc_order,
        &latest_is("h1"),
        "h0"
    ));
    assert!(!loro_meta_latest_strictly_later(
        &doc_order,
        &latest_is("h0"),
        "h1"
    ));
    assert!(loro_meta_latest_strictly_later(
        &doc_order,
        &latest_is("m0"),
        "h1"
    ));
    assert!(!loro_meta_latest_strictly_later(
        &doc_order,
        &latest_is("h1"),
        "m0"
    ));
    assert!(loro_meta_latest_strictly_later(
        &doc_order,
        &latest_is("m1"),
        "m0"
    ));
    assert!(!loro_meta_latest_strictly_later(
        &doc_order,
        &latest_is("m0"),
        "m1"
    ));
}

#[test]
fn branch_c2_meta_gate_respects_settlement_ledger_and_steer_statuses() {
    let missing = BTreeMap::from([(
        "missingHistoryUserMsgIds".to_string(),
        json!({ "u1": true }),
    )]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&missing, "m-1", "u1", Some("busy".into())),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("missing_history".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        })
    );

    let handled = BTreeMap::from([("lastHandledUserMsgId".to_string(), json!("u1"))]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&handled, "m-1", "u1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Applied,
            receipt: BranchC2ReceiptAction::MarkApplied,
        })
    );

    let settled = BTreeMap::from([("settledActivationUserMsgId".to_string(), json!("u1"))]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&settled, "m-1", "u1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Applied,
            receipt: BranchC2ReceiptAction::MarkApplied,
        })
    );

    let ledger_unknown = BTreeMap::from([(
        "steerOperationLedger".to_string(),
        json!({ "steer:u1": { "phase": "dispatched", "delivery": "unknown", "cancellationPolicy": "promote" } }),
    )]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&ledger_unknown, "m-1", "u1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
        })
    );

    let ledger_preserve = BTreeMap::from([(
        "steerOperationLedger".to_string(),
        json!({ "steer:u1": { "phase": "settled", "delivery": "not_applied", "cancellationPolicy": "preserve", "status": "pending" } }),
    )]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&ledger_preserve, "m-1", "u1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("canceled".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        })
    );

    let ledger_applied = BTreeMap::from([(
        "steerOperationLedger".to_string(),
        json!({ "steer:u1": { "phase": "submitted", "delivery": "applied", "cancellationPolicy": "promote" } }),
    )]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&ledger_applied, "m-1", "u1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Applied,
            receipt: BranchC2ReceiptAction::MarkApplied,
        })
    );

    let status_unknown = BTreeMap::from([(
        "steerTurnStatuses".to_string(),
        json!({ "u1": "delivery_unknown" }),
    )]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&status_unknown, "m-1", "u1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
        })
    );

    let status_pending =
        BTreeMap::from([("steerTurnStatuses".to_string(), json!({ "u1": "pending" }))]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&status_pending, "m-1", "u1", Some("busy".into()),),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::PromotedToPending {
                reason: Some("busy".to_string()),
                dispatch_accepted: false,
            },
            receipt: BranchC2ReceiptAction::MarkWaitingAndClearUncertain,
        })
    );

    let status_processing = BTreeMap::from([(
        "steerTurnStatuses".to_string(),
        json!({ "u1": "processing" }),
    )]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&status_processing, "m-1", "u1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Applied,
            receipt: BranchC2ReceiptAction::MarkApplied,
        })
    );

    let status_failed =
        BTreeMap::from([("steerTurnStatuses".to_string(), json!({ "u1": "failed" }))]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&status_failed, "m-1", "u1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("failed".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        })
    );

    let status_pending_apply = BTreeMap::from([(
        "steerTurnStatuses".to_string(),
        json!({ "u1": "pending_apply" }),
    )]);
    assert_eq!(
        classify_meta_before_branch_c2_promotion(&status_pending_apply, "m-1", "u1", None),
        None
    );
}

#[test]
fn classify_steer_rpc_outcome_checks_disposition_before_recovery_owned() {
    assert_eq!(
        classify_steer_rpc_outcome(Ok(json!({ "applied": true, "recoveryOwned": true }))),
        ClassifiedSteerRpc::Applied
    );
    assert_eq!(
        classify_steer_rpc_outcome(Ok(json!({ "accepted": true, "disposition": "error" }))),
        ClassifiedSteerRpc::Applied
    );

    for recovery_owned in [true, false] {
        assert_eq!(
            classify_steer_rpc_outcome(Ok(json!({
                "applied": false,
                "recoveryOwned": recovery_owned,
                "disposition": "delivery-unknown"
            }))),
            ClassifiedSteerRpc::Ambiguous,
            "delivery-unknown must always be Ambiguous (recoveryOwned={recovery_owned})"
        );
        assert_eq!(
            classify_steer_rpc_outcome(Ok(json!({
                "applied": false,
                "recoveryOwned": recovery_owned,
                "disposition": "promotion-failed"
            }))),
            ClassifiedSteerRpc::EligibleForPromotion {
                reason: Some("promotion-failed".to_string())
            },
            "promotion-failed must always be EligibleForPromotion (recoveryOwned={recovery_owned})"
        );
        for term in [
            "archived",
            "session_archived",
            "session_owner_changed",
            "workspace_read_only",
            "forbidden",
            "canceled",
            "cancelled",
        ] {
            assert_eq!(
                classify_steer_rpc_outcome(Ok(json!({
                    "applied": false,
                    "recoveryOwned": recovery_owned,
                    "disposition": term
                }))),
                ClassifiedSteerRpc::TerminalRefusal {
                    reason: Some(term.to_string()),
                    is_forbidden_err: false,
                },
                "{term} must always be TerminalRefusal (recoveryOwned={recovery_owned})"
            );
        }
        for ambig in ["error", "unknown", "deferred", ""] {
            assert_eq!(
                classify_steer_rpc_outcome(Ok(json!({
                    "applied": false,
                    "recoveryOwned": recovery_owned,
                    "disposition": ambig
                }))),
                ClassifiedSteerRpc::Ambiguous,
                "disposition={ambig:?} must always be Ambiguous (recoveryOwned={recovery_owned})"
            );
        }
        assert_eq!(
            classify_steer_rpc_outcome(Ok(json!({
                "applied": false,
                "recoveryOwned": recovery_owned
            }))),
            ClassifiedSteerRpc::Ambiguous,
            "missing disposition must always be Ambiguous (recoveryOwned={recovery_owned})"
        );
    }

    for requeue_disp in ["no-active-turn", "stale-turn", "unsupported"] {
        assert_eq!(
            classify_steer_rpc_outcome(Ok(json!({
                "applied": false,
                "recoveryOwned": true,
                "disposition": requeue_disp
            }))),
            ClassifiedSteerRpc::RecoveryOwned {
                disposition: Some(requeue_disp.to_string())
            },
            "{requeue_disp} + recoveryOwned=true must be RecoveryOwned"
        );
        assert_eq!(
            classify_steer_rpc_outcome(Ok(json!({
                "applied": false,
                "recoveryOwned": false,
                "disposition": requeue_disp
            }))),
            ClassifiedSteerRpc::EligibleForPromotion {
                reason: Some(requeue_disp.to_string())
            },
            "{requeue_disp} + recoveryOwned=false must be EligibleForPromotion"
        );
    }
    assert_eq!(
        classify_steer_rpc_outcome(Ok(json!({
            "applied": false,
            "recoveryOwned": true,
            "disposition": "busy"
        }))),
        ClassifiedSteerRpc::RecoveryOwned {
            disposition: Some("busy".to_string())
        },
        "busy + recoveryOwned=true must remain RecoveryOwned"
    );
    assert_eq!(
        classify_steer_rpc_outcome(Ok(json!({
            "applied": false,
            "recoveryOwned": false,
            "disposition": "busy"
        }))),
        ClassifiedSteerRpc::Ambiguous,
        "busy + recoveryOwned=false must NOT promote (TS Edit & Resend / rewrite-conflict lease)"
    );
}

#[test]
fn unproven_pending_apply_replay_gate_blocks_active_canceled_and_pending_meta_and_allows_finished()
{
    let empty_meta = BTreeMap::new();
    let empty_doc = json!({});
    let status_pa = BTreeMap::from([(
        "steerTurnStatuses".to_string(),
        json!({ "u1": "pending_apply" }),
    )]);
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(&status_pa, &empty_doc, "u1", "a1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
        })
    );

    let ledger_prepared = BTreeMap::from([(
        "steerOperationLedger".to_string(),
        json!({ "steer:u1": { "phase": "prepared", "delivery": "pending" } }),
    )]);
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(&ledger_prepared, &empty_doc, "u1", "a1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
        })
    );

    let ledger_settled_not_applied = BTreeMap::from([(
        "steerOperationLedger".to_string(),
        json!({ "steer:u1": { "phase": "settled", "delivery": "not_applied" } }),
    )]);
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(
            &ledger_settled_not_applied,
            &empty_doc,
            "u1",
            "a1",
            None
        ),
        None
    );

    let canceled_target = BTreeMap::from([("lastCanceledTurn".to_string(), json!("a1"))]);
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(&canceled_target, &empty_doc, "u1", "a1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("canceled".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        })
    );

    // Modern Stop: `:meta.lastCanceledTurn = "cancel-request:<req>"` + `:s:<sid>.cancelRequest`.
    let modern_meta = BTreeMap::from([(
        "lastCanceledTurn".to_string(),
        json!("cancel-request:req-1"),
    )]);
    let doc_modern_stop_target = json!({
        "cancelRequest": { "id": "req-1", "turnId": "a1", "pauseInbox": true }
    });
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(
            &modern_meta,
            &doc_modern_stop_target,
            "u1",
            "a1",
            None
        ),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("canceled".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        })
    );
    // Modern Stop with `turnId == "cancel-active"` and omitted `pauseInbox` (defaults to Stop=true).
    let doc_modern_stop_active = json!({
        "cancelRequest": { "id": "req-1", "turnId": "cancel-active" }
    });
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(
            &modern_meta,
            &doc_modern_stop_active,
            "u1",
            "a1",
            None
        ),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("canceled".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        })
    );
    // Modern Stop naming `a1.userTurnId` (`u0`) even after TS daemon cleared `lastCanceledTurn`.
    let doc_ts_finalized_stop_user_turn = json!({
        "cancelRequest": { "id": "req-2", "turnId": "u0", "pauseInbox": true }
    });
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(
            &empty_meta,
            &doc_ts_finalized_stop_user_turn,
            "u1",
            "a1",
            Some("u0")
        ),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("canceled".to_string()),
            },
            receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
        })
    );
    // Modern Stop in-flight (`lastCanceledTurn = "cancel-request:req-1"` before doc synced) fails closed.
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(&modern_meta, &empty_doc, "u1", "a1", None),
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
        })
    );
    // Interrupt (`pauseInbox: false`) and Stop of an earlier turn (`a0`) do NOT falsely cancel `a1`.
    let doc_interrupt = json!({
        "cancelRequest": { "id": "req-1", "turnId": "a1", "pauseInbox": false }
    });
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(&modern_meta, &doc_interrupt, "u1", "a1", None),
        None
    );
    let doc_earlier_turn_stop = json!({
        "cancelRequest": { "id": "req-1", "turnId": "a0", "pauseInbox": true }
    });
    assert_eq!(
        classify_unproven_pending_apply_replay_meta(
            &modern_meta,
            &doc_earlier_turn_stop,
            "u1",
            "a1",
            Some("u0")
        ),
        None
    );

    // Active steered target assistant blocks unproven replay.
    let doc_active_target = json!({
        "lodySteerLinks": { "u1": { "targetId": "a1" } },
        "history": [
            { "id": "a1", "role": "assistant", "finished": false },
            { "id": "u1", "role": "user", "status": "pending_apply" }
        ]
    });
    let (target, decision) =
        check_unproven_loro_pending_apply_replay_gate(&empty_meta, &doc_active_target, "u1", "");
    assert_eq!(target, "a1");
    assert_eq!(
        decision,
        Some(BranchC2MetaDecision {
            finish: RoostSteerFinish::Unknown {
                reason: Some("steer_outcome_unknown".to_string()),
            },
            receipt: BranchC2ReceiptAction::MarkUnknownAndUncertain,
        })
    );

    // Finished steered target assistant allows unproven replay when not canceled/pending in meta.
    let doc_finished_target = json!({
        "lodySteerLinks": { "u1": { "targetId": "a1" } },
        "history": [
            { "id": "a1", "role": "assistant", "userTurnId": "u0", "finished": true },
            { "id": "u1", "role": "user", "status": "pending_apply" }
        ]
    });
    assert_eq!(
        check_unproven_loro_pending_apply_replay_gate(&empty_meta, &doc_finished_target, "u1", ""),
        ("a1".to_string(), None)
    );
    // Target assistant ended with `stopReason: "cancelled"` blocks resurrection even without cancelRequest.
    let doc_canceled_entry = json!({
        "lodySteerLinks": { "u1": { "targetId": "a1" } },
        "history": [
            { "id": "a1", "role": "assistant", "finished": true, "stopReason": "cancelled" },
            { "id": "u1", "role": "user", "status": "pending_apply" }
        ]
    });
    assert_eq!(
        check_unproven_loro_pending_apply_replay_gate(&empty_meta, &doc_canceled_entry, "u1", ""),
        (
            "a1".to_string(),
            Some(BranchC2MetaDecision {
                finish: RoostSteerFinish::Unknown {
                    reason: Some("canceled".to_string()),
                },
                receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
            })
        )
    );
    // Even if `a1` is finished, `lastCanceledTurn == "a1"` still blocks resurrection.
    assert_eq!(
        check_unproven_loro_pending_apply_replay_gate(
            &canceled_target,
            &doc_finished_target,
            "u1",
            ""
        ),
        (
            "a1".to_string(),
            Some(BranchC2MetaDecision {
                finish: RoostSteerFinish::Unknown {
                    reason: Some("canceled".to_string()),
                },
                receipt: BranchC2ReceiptAction::ClearReceiptAndUncertain,
            })
        )
    );

    // Unlinked `pending_apply` blocks while ANY assistant is active and allows when idle.
    let doc_unlinked_active = json!({
        "history": [
            { "id": "a_other", "role": "assistant", "finished": false },
            { "id": "u1", "role": "user", "status": "pending_apply" }
        ]
    });
    assert!(
        check_unproven_loro_pending_apply_replay_gate(&empty_meta, &doc_unlinked_active, "u1", "")
            .1
            .is_some()
    );
    let doc_unlinked_idle = json!({
        "history": [
            { "id": "a_other", "role": "assistant", "finished": true },
            { "id": "u1", "role": "user", "status": "pending_apply" }
        ]
    });
    assert_eq!(
        check_unproven_loro_pending_apply_replay_gate(&empty_meta, &doc_unlinked_idle, "u1", ""),
        (String::new(), None)
    );
}
