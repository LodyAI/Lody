use super::*;
use crate::e2ee::{ClientE2eeEngine, E2EE_REASON_PENDING_WIPE, E2eeStateV2};
use crate::e2ee_runtime::{E2eeEventSink, E2eeRuntimeEventSink};
use crate::host_bridge::ClientHostBridge;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, StreamsTokenPort,
    WellKnownDiscoveryDoc,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, SessionId, StreamsSyncToken, UserId, VirtualClock,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId, decode_json_body,
    encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig};
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

struct TestBackend {
    profile: ServerProfile,
}

#[async_trait]
impl AuthAndAccessPort for TestBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &lody_ports::MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("u-test".to_string())))
    }
}

#[async_trait]
impl StreamsTokenPort for TestBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }

    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _workspace_id: &WorkspaceId,
        _host_auth_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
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
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }
}

fn test_profile() -> ServerProfile {
    ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-rt-tests".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

struct ReentrancyCheckedE2eeEngine {
    modes: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states_v2: RwLock<BTreeMap<WorkspaceId, E2eeStateV2>>,
    /// Simulates `LoroE2eeRuntimeEngine`'s `workspaces` write lock held while invoking sync sinks.
    /// Any reentrant `set_content_remote_ready` call inside a sink will panic immediately!
    workspaces_lock: RwLock<()>,
    remote_ready_calls: AtomicUsize,
    v1_sink: Mutex<Option<E2eeEventSink>>,
    v2_sink: Mutex<Option<E2eeRuntimeEventSink>>,
}

impl ReentrancyCheckedE2eeEngine {
    fn new() -> Self {
        Self {
            modes: RwLock::new(BTreeMap::new()),
            states_v2: RwLock::new(BTreeMap::new()),
            workspaces_lock: RwLock::new(()),
            remote_ready_calls: AtomicUsize::new(0),
            v1_sink: Mutex::new(None),
            v2_sink: Mutex::new(None),
        }
    }

    fn emit_v1_under_workspaces_write_lock(&self, state: E2eeState) {
        let _guard = self.workspaces_lock.write();
        if let Some(sink) = self.v1_sink.lock().clone() {
            sink(state);
        }
    }

    fn emit_v2_under_workspaces_write_lock(&self, ev: lody_mobile_projection::E2eeStateEvent) {
        let _guard = self.workspaces_lock.write();
        if let Some(sink) = self.v2_sink.lock().clone() {
            sink(ev);
        }
    }
}

#[async_trait]
impl ClientE2eeEngine for ReentrancyCheckedE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.read().get(workspace_id).cloned()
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

    fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.modes
            .read()
            .get(workspace_id)
            .cloned()
            .unwrap_or(WorkspaceSecurityMode::Unknown)
    }

    async fn open_inbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }

    async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self.states_v2.read().get(workspace_id).cloned())
    }

    fn set_content_remote_ready(&self, _workspace_id: &WorkspaceId, _ready: bool) {
        // Must NEVER be called while `workspaces_lock` is already held (would deadlock in prod!).
        let _guard = self
            .workspaces_lock
            .try_write()
            .expect("reentrancy deadlock: set_content_remote_ready called inside E2EE event sink");
        self.remote_ready_calls.fetch_add(1, Ordering::SeqCst);
    }

    fn attach_event_sink(&self, sink: E2eeEventSink) {
        *self.v1_sink.lock() = Some(sink);
    }

    fn attach_runtime_event_sink(&self, sink: E2eeRuntimeEventSink) {
        *self.v2_sink.lock() = Some(sink);
    }
}

#[test]
fn multi_action_rpc_access_classes_match_req_write_24_and_req_e2ee_30() {
    // 1. AgentRoles: None | "list" -> ReadOnly; "save" | "delete" -> WorkspaceWrite
    assert_eq!(
        RuntimeRpcMethod::AgentRoles.access_class(&json!({})),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::AgentRoles.access_class(&json!({ "action": "list" })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::AgentRoles.access_class(&json!({ "action": "save" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );
    assert_eq!(
        RuntimeRpcMethod::AgentRoles.access_class(&json!({ "action": "delete" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );

    // 2. ForkSession: "read" -> ReadOnly; "send" -> WorkspaceWrite
    assert_eq!(
        RuntimeRpcMethod::ForkSession.access_class(&json!({ "action": "read" })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::ForkSession.access_class(&json!({ "action": "send" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );

    // 3. SessionPreview: None | "status" -> ReadOnly; "create" | "revoke" -> WorkspaceWrite
    assert_eq!(
        RuntimeRpcMethod::SessionPreview.access_class(&json!({})),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::SessionPreview.access_class(&json!({ "action": "status" })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::SessionPreview.access_class(&json!({ "action": "create" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );
    assert_eq!(
        RuntimeRpcMethod::SessionPreview.access_class(&json!({ "action": "revoke" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );

    // 4. LocalProjects: None | machines | roots | browse | cancel -> ReadOnly; createDirectory | add -> Write
    for read_action in [
        None,
        Some("machines"),
        Some("roots"),
        Some("browse"),
        Some("cancel"),
    ] {
        let p = match read_action {
            Some(a) => json!({ "action": a }),
            None => json!({}),
        };
        assert_eq!(
            RuntimeRpcMethod::LocalProjects.access_class(&p),
            RuntimeRpcAccessClass::ReadOnly,
            "localProjects {read_action:?}"
        );
    }
    for write_action in ["createDirectory", "add"] {
        assert_eq!(
            RuntimeRpcMethod::LocalProjects.access_class(&json!({ "action": write_action })),
            RuntimeRpcAccessClass::WorkspaceWrite,
            "localProjects {write_action}"
        );
    }

    // 5. PromptShortcuts: list | read | select -> ReadOnly; save -> WorkspaceWrite
    for read_action in ["list", "read", "select"] {
        assert_eq!(
            RuntimeRpcMethod::PromptShortcuts.access_class(&json!({ "action": read_action })),
            RuntimeRpcAccessClass::ReadOnly
        );
    }
    assert_eq!(
        RuntimeRpcMethod::PromptShortcuts.access_class(&json!({ "action": "save" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );

    // 6. MachineSettings: list | ping -> ReadOnly; rename | remove -> WorkspaceWrite
    for read_action in ["list", "ping"] {
        assert_eq!(
            RuntimeRpcMethod::MachineSettings.access_class(&json!({ "action": read_action })),
            RuntimeRpcAccessClass::ReadOnly
        );
    }
    for write_action in ["rename", "remove"] {
        assert_eq!(
            RuntimeRpcMethod::MachineSettings.access_class(&json!({ "action": write_action })),
            RuntimeRpcAccessClass::WorkspaceWrite
        );
    }

    // 7. ProjectSettings: getWorktree | getDefaultMcp | getHistory -> ReadOnly; mutations -> Write
    for read_action in ["getWorktree", "getDefaultMcp", "getHistory"] {
        assert_eq!(
            RuntimeRpcMethod::ProjectSettings.access_class(&json!({ "action": read_action })),
            RuntimeRpcAccessClass::ReadOnly
        );
    }
    for write_action in [
        "setWorktree",
        "setDefaultMcp",
        "deleteLocalProject",
        "syncHistory",
        "importHistory",
        "resolveHistoryConflict",
    ] {
        assert_eq!(
            RuntimeRpcMethod::ProjectSettings.access_class(&json!({ "action": write_action })),
            RuntimeRpcAccessClass::WorkspaceWrite
        );
    }

    // 8. AgentProviders: None | list | reviewRead -> ReadOnly; save/delete -> WorkspaceWrite
    for read_action in [None, Some("list"), Some("reviewRead")] {
        let p = match read_action {
            Some(a) => json!({ "action": a }),
            None => json!({}),
        };
        assert_eq!(
            RuntimeRpcMethod::AgentProviders.access_class(&p),
            RuntimeRpcAccessClass::ReadOnly
        );
    }
    assert_eq!(
        RuntimeRpcMethod::AgentProviders.access_class(&json!({ "action": "save" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );
}

#[tokio::test]
async fn execute_and_runtime_call_enforce_symmetric_e2ee_precedence_and_workspace_role_isolation() {
    let dir = std::env::temp_dir().join(format!("lody-rt-sym-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let (client_io, _server_io) = duplex(16 * 1024);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ReentrancyCheckedE2eeEngine::new());
    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let ws_a = WorkspaceId("ws-enc-a".to_string());
    let ws_b = WorkspaceId("ws-plain-b".to_string());
    let g = "b".repeat(64);
    e2ee.modes.write().insert(
        ws_a.clone(),
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: g.clone(),
        },
    );
    e2ee.modes
        .write()
        .insert(ws_b.clone(), WorkspaceSecurityMode::Plaintext);

    // 1. UpgradeRequired beats ReadOnlyRole identically in BOTH runtime_call() and execute()!
    runtime.set_workspace_read_only_for(&ws_a, true);
    e2ee.states_v2.write().insert(
        ws_a.clone(),
        E2eeStateV2::UpgradeRequired {
            workspace_id: ws_a.clone(),
            upgrade_required: "v99".to_string(),
        },
    );
    let rc_err = runtime
        .runtime_call(
            Some(&ws_a),
            "renameSession",
            json!({ "workspaceId": ws_a.0, "sessionId": "s1", "title": "x" }),
        )
        .await
        .expect_err("runtime_call write blocked by upgrade_required");
    assert_eq!(rc_err.message, "e2ee_upgrade_required");

    let ex_err = runtime
        .execute(ClientCommand::Session {
            action: "create".to_string(),
            workspace_id: ws_a.clone(),
            session_id: None,
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("execute write blocked by upgrade_required before workspace_read_only");
    assert_eq!(ex_err.message, "e2ee_upgrade_required");

    // Read RPCs also fail closed with e2ee_upgrade_required, while snoozePresets is exempt!
    let rc_read_err = runtime
        .runtime_call(
            Some(&ws_a),
            "requestCatalog",
            json!({ "workspaceId": ws_a.0 }),
        )
        .await
        .expect_err("non-exempt read RPC blocked by upgrade_required");
    assert_eq!(rc_read_err.message, "e2ee_upgrade_required");
    assert!(
        runtime
            .runtime_call(
                Some(&ws_a),
                "snoozePresets",
                json!({ "workspaceId": ws_a.0 })
            )
            .await
            .is_ok(),
        "snoozePresets must stay exempt from E2EE read pre-gate"
    );

    // 2. Revoked (PendingWipe) beats ReadOnlyRole in BOTH execute() and runtime_call().
    e2ee.states_v2.write().insert(
        ws_a.clone(),
        E2eeStateV2::PendingWipe {
            workspace_id: ws_a.clone(),
            wiped_reason: "revoked".to_string(),
        },
    );
    assert_eq!(
        runtime
            .execute(ClientCommand::History {
                action: "read".to_string(),
                workspace_id: ws_a.clone(),
                session_id: SessionId("s1".to_string()),
                payload: json!({}),
            })
            .await
            .expect_err("execute read revoked")
            .message,
        "e2ee_device_revoked"
    );

    // 3. Unlocked Guest (SealingHeld + ReadOnlyRole) reports workspace_read_only, whereas
    // ReadWrite role with SealingHeld reports e2ee_workspace_locked!
    e2ee.states_v2.write().insert(
        ws_a.clone(),
        E2eeStateV2::SealingHeld {
            workspace_id: ws_a.clone(),
            epoch: Some(1),
        },
    );
    assert_eq!(
        runtime
            .runtime_call(
                Some(&ws_a),
                "agentRoles",
                json!({ "workspaceId": ws_a.0, "action": "save" }),
            )
            .await
            .expect_err("guest SealingHeld -> workspace_read_only")
            .message,
        "workspace_read_only"
    );
    runtime.set_workspace_read_only_for(&ws_a, false);
    assert_eq!(
        runtime
            .runtime_call(
                Some(&ws_a),
                "agentRoles",
                json!({ "workspaceId": ws_a.0, "action": "save" }),
            )
            .await
            .expect_err("writer SealingHeld -> e2ee_workspace_locked")
            .message,
        "e2ee_workspace_locked"
    );

    // 4. Multi-workspace role_policy isolation: setting ws_a ReadOnlyRole does NOT affect ws_b!
    runtime.set_workspace_read_only_for(&ws_a, true);
    assert_eq!(
        runtime.role_policy_for(&ws_a),
        WorkspaceRolePolicy::ReadOnlyRole
    );
    assert_eq!(
        runtime.role_policy_for(&ws_b),
        WorkspaceRolePolicy::ReadWrite
    );
    assert!(!runtime.workspace_read_only_for(&ws_b));

    // 5. Unknown workspace fails closed on BOTH execute() and runtime_call().
    let ws_unknown = WorkspaceId("ws-unknown".to_string());
    assert_eq!(
        runtime
            .runtime_call(
                Some(&ws_unknown),
                "requestCatalog",
                json!({ "workspaceId": ws_unknown.0 }),
            )
            .await
            .expect_err("unknown workspace must fail closed")
            .message,
        "e2ee_workspace_locked"
    );

    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn evict_workspace_cleans_all_subsystems_avoids_e2ee_reentrancy_and_retries_drop_busy() {
    let dir = std::env::temp_dir().join(format!("lody-rt-evict-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let drop_attempts = Arc::new(AtomicUsize::new(0));
    let drop_done = Arc::new(tokio::sync::Notify::new());
    let drop_attempts_srv = Arc::clone(&drop_attempts);
    let drop_done_srv = Arc::clone(&drop_done);

    let (client_io, server_io) = duplex(64 * 1024);
    let srv_task = tokio::spawn(async move {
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
                ClientRequest::DropNamespace { .. } => {
                    let n = drop_attempts_srv.fetch_add(1, Ordering::SeqCst) + 1;
                    if n <= 2 {
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::Storage(
                                "NAMESPACE_DROP_BUSY: namespace is still in use".to_string(),
                            ),
                        }
                    } else {
                        drop_done_srv.notify_one();
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                            },
                        }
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
            if let Ok(frame) = encode_length_prefixed(&reply) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ReentrancyCheckedE2eeEngine::new());
    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        Arc::clone(&repo_client),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_000)),
    );
    let ws = WorkspaceId("ws-evict".to_string());
    e2ee.modes.write().insert(
        ws.clone(),
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "c".repeat(64),
        },
    );
    e2ee.states_v2.write().insert(
        ws.clone(),
        E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: "c".repeat(64),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        },
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    let cat = runtime
        .catalog_sync
        .attach_workspace(&ws, ns.clone(), false);
    drop(
        runtime
            .session_sync
            .ensure_workspace(&ws, ns, Some(cat), false),
    );
    runtime.set_workspace_read_only_for(&ws, true);
    runtime.doc_bridge.set_workspace_remote_degraded(&ws, true);

    assert!(runtime.session_sync.get_workspace(&ws).is_some());
    assert!(runtime.catalog_sync.get_workspace(&ws).is_some());
    assert_eq!(runtime.active_workspace(), Some(ws.clone()));
    assert_eq!(
        runtime.role_policy_for(&ws),
        WorkspaceRolePolicy::ReadOnlyRole
    );

    // Fire V2 Revoked event WHILE holding `e2ee.workspaces_lock.write()`.
    // Must clean session_sync, catalog_sync, doc_bridge, role_policies, active_workspace WITHOUT
    // calling back into `e2ee.set_content_remote_ready`, AND retry DropNamespace past BUSY!
    e2ee.emit_v2_under_workspaces_write_lock(lody_mobile_projection::E2eeStateEvent {
        workspace_id: ws.0.clone(),
        state: lody_mobile_projection::E2eeWorkspaceStateKind::Revoked,
        genesis_hash: None,
        epoch: None,
        device_id: None,
        safety_number: None,
        reason: Some("revoked".to_string()),
        requires_recovery: None,
    });

    assert!(runtime.session_sync.get_workspace(&ws).is_none());
    assert!(runtime.catalog_sync.get_workspace(&ws).is_none());
    assert_eq!(runtime.active_workspace(), None);
    assert_eq!(runtime.role_policy_for(&ws), WorkspaceRolePolicy::ReadWrite);
    assert_eq!(
        e2ee.remote_ready_calls.load(Ordering::SeqCst),
        0,
        "sync E2EE event sink must NEVER reenter e2ee_engine.set_content_remote_ready"
    );

    // Also fire V1 PinRejected(pending_wipe) under write lock -> idempotent & no reentrancy!
    e2ee.emit_v1_under_workspaces_write_lock(E2eeState::PinRejected {
        workspace_id: ws.clone(),
        reason: format!("{E2EE_REASON_PENDING_WIPE}: wipe"),
    });
    assert_eq!(e2ee.remote_ready_calls.load(Ordering::SeqCst), 0);

    tokio::time::timeout(std::time::Duration::from_secs(3), drop_done.notified())
        .await
        .expect("drop_namespace must retry past NAMESPACE_DROP_BUSY and succeed");
    assert!(drop_attempts.load(Ordering::SeqCst) >= 3);

    // Explicit detach_workspace DOES call set_content_remote_ready(ws, false).
    runtime.detach_workspace(&ws).expect("detach workspace");
    assert_eq!(e2ee.remote_ready_calls.load(Ordering::SeqCst), 1);

    srv_task.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn execute_fail_closed_allowlist_blocks_all_mutations_unknowns_and_non_plaintext_shares() {
    let dir = std::env::temp_dir().join(format!("lody-rt-inv1-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let make_runtime = |read_only_offline: bool| {
        let (client_io, _server_io) = duplex(8192);
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let e2ee = Arc::new(ReentrancyCheckedE2eeEngine::new());
        let profile = test_profile();
        let runtime = LodyClientRuntime::new(
            repo_client,
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_000)),
        );
        (runtime, e2ee, profile, _server_io, read_only_offline)
    };

    let (runtime, e2ee, profile, _srv_online, _) = make_runtime(false);
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start online runtime");

    let (offline_rt, offline_e2ee, offline_profile, _srv_offline, _) = make_runtime(true);
    offline_rt
        .start(ClientStartConfig {
            server_profile: offline_profile,
            base_data_dir: dir.join("offline"),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start offline runtime");

    let ws_plain = WorkspaceId("ws-inv1-plain".to_string());
    let ws_enc = WorkspaceId("ws-inv1-enc".to_string());
    let ws_unknown = WorkspaceId("ws-inv1-unknown".to_string());
    let g = "e".repeat(64);

    e2ee.modes
        .write()
        .insert(ws_plain.clone(), WorkspaceSecurityMode::Plaintext);
    e2ee.modes.write().insert(
        ws_enc.clone(),
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: g.clone(),
        },
    );
    offline_e2ee
        .modes
        .write()
        .insert(ws_plain.clone(), WorkspaceSecurityMode::Plaintext);

    let mutating_commands = |ws: &WorkspaceId| -> Vec<(&'static str, ClientCommand)> {
        vec![
            (
                "workspace.set_pin_section",
                ClientCommand::Workspace {
                    action: "set_pin_section".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({ "sectionId": "sec-1", "value": {} }),
                },
            ),
            (
                "workspace.delete_pin_section",
                ClientCommand::Workspace {
                    action: "delete_pin_section".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({ "sectionId": "sec-1" }),
                },
            ),
            (
                "workspace.upsert_agent_role",
                ClientCommand::Workspace {
                    action: "upsert_agent_role".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({ "roleId": "r-1", "value": {} }),
                },
            ),
            (
                "workspace.delete_agent_role",
                ClientCommand::Workspace {
                    action: "delete_agent_role".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({ "roleId": "r-1" }),
                },
            ),
            (
                "workspace.upsert_mcp_server",
                ClientCommand::Workspace {
                    action: "upsert_mcp_server".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({ "mcpServerId": "m-1", "value": {} }),
                },
            ),
            (
                "workspace.delete_mcp_server",
                ClientCommand::Workspace {
                    action: "delete_mcp_server".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({ "mcpServerId": "m-1" }),
                },
            ),
            (
                "workspace.unknown_action",
                ClientCommand::Workspace {
                    action: "future_mutation".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({}),
                },
            ),
            (
                "extended.catalog.set_pin_section",
                ClientCommand::Extended {
                    namespace: "catalog".to_string(),
                    action: "set_pin_section".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0, "sectionId": "sec-1", "value": {} }),
                },
            ),
            (
                "extended.catalog.delete_pin_section",
                ClientCommand::Extended {
                    namespace: "catalog".to_string(),
                    action: "delete_pin_section".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0, "sectionId": "sec-1" }),
                },
            ),
            (
                "extended.catalog.upsert_agent_role",
                ClientCommand::Extended {
                    namespace: "catalog".to_string(),
                    action: "upsert_agent_role".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspace_id": ws.0, "roleId": "r-1", "value": {} }),
                },
            ),
            (
                "extended.catalog.delete_agent_role",
                ClientCommand::Extended {
                    namespace: "catalog".to_string(),
                    action: "delete_agent_role".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0, "roleId": "r-1" }),
                },
            ),
            (
                "extended.catalog.upsert_mcp_server",
                ClientCommand::Extended {
                    namespace: "catalog".to_string(),
                    action: "upsert_mcp_server".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0, "mcpServerId": "m-1", "value": {} }),
                },
            ),
            (
                "extended.catalog.delete_mcp_server",
                ClientCommand::Extended {
                    namespace: "catalog".to_string(),
                    action: "delete_mcp_server".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0, "mcpServerId": "m-1" }),
                },
            ),
            (
                "extended.catalog.unknown_action",
                ClientCommand::Extended {
                    namespace: "catalog".to_string(),
                    action: "future_catalog_write".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "extended.settings.set",
                ClientCommand::Extended {
                    namespace: "settings".to_string(),
                    action: "set".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0, "key": "k", "value": "v" }),
                },
            ),
            (
                "extended.settings.delete",
                ClientCommand::Extended {
                    namespace: "settings".to_string(),
                    action: "delete".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0, "key": "k" }),
                },
            ),
            (
                "extended.settings.register_push_device",
                ClientCommand::Extended {
                    namespace: "settings".to_string(),
                    action: "register_push_device".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": ws.0,
                        "platform": "ios",
                        "deviceToken": "tok"
                    }),
                },
            ),
            (
                "extended.settings.unknown",
                ClientCommand::Extended {
                    namespace: "settings".to_string(),
                    action: "reset_all".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "extended.preview.comments_add",
                ClientCommand::Extended {
                    namespace: "preview".to_string(),
                    action: "comments_add".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": ws.0,
                        "targetId": "t-1",
                        "comment": { "text": "hi" }
                    }),
                },
            ),
            (
                "extended.preview.unknown",
                ClientCommand::Extended {
                    namespace: "preview".to_string(),
                    action: "comments_delete".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "extended.search.define_index",
                ClientCommand::Extended {
                    namespace: "search".to_string(),
                    action: "define_index".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "extended.search.drop_index",
                ClientCommand::Extended {
                    namespace: "search".to_string(),
                    action: "drop_index".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "extended.search.unknown",
                ClientCommand::Extended {
                    namespace: "search".to_string(),
                    action: "reindex".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "extended.message.send",
                ClientCommand::Extended {
                    namespace: "message".to_string(),
                    action: "send".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0, "sessionId": "s-1" }),
                },
            ),
            (
                "extended.client.unknown",
                ClientCommand::Extended {
                    namespace: "client".to_string(),
                    action: "future_client_write".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "extended.mobile.unknown",
                ClientCommand::Extended {
                    namespace: "mobile".to_string(),
                    action: "future_mobile_write".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "extended.unknown_namespace",
                ClientCommand::Extended {
                    namespace: "future_ns".to_string(),
                    action: "anything".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                },
            ),
            (
                "session.unknown_action",
                ClientCommand::Session {
                    action: "future_session_write".to_string(),
                    workspace_id: ws.clone(),
                    session_id: Some(SessionId("s-1".to_string())),
                    turn_id: None,
                    payload: json!({}),
                },
            ),
        ]
    };

    // 1. Guest (`ReadOnlyRole`) blocks EVERY mutating/unknown command with `workspace_read_only`.
    runtime.set_workspace_read_only_for(&ws_plain, true);
    for (label, cmd) in mutating_commands(&ws_plain) {
        let err = runtime
            .execute(cmd)
            .await
            .expect_err(&format!("Guest must block {label}"));
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}: {err:?}");
        assert_eq!(err.message, "workspace_read_only", "{label}: {err:?}");
    }

    // Verified read-only/status commands remain allowed for Guest.
    assert!(
        runtime
            .execute(ClientCommand::Workspace {
                action: "status".to_string(),
                workspace_id: Some(ws_plain.clone()),
                payload: json!({}),
            })
            .await
            .is_ok()
    );
    assert!(
        runtime
            .execute(ClientCommand::Extended {
                namespace: "client".to_string(),
                action: "status".to_string(),
                schema_version: 1,
                payload: json!({ "workspaceId": ws_plain.0 }),
            })
            .await
            .is_ok()
    );

    // 2. `read_only_offline == true` blocks EVERY mutating/unknown command with `workspace_read_only`.
    for (label, cmd) in mutating_commands(&ws_plain) {
        let err = offline_rt
            .execute(cmd)
            .await
            .expect_err(&format!("read_only_offline must block {label}"));
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}: {err:?}");
        assert_eq!(err.message, "workspace_read_only", "{label}: {err:?}");
    }

    // 3. Encrypted `SealingHeld`, `AwaitingKeys`, and `UpgradeRequired` block EVERY mutating/unknown command.
    for (state_label, state, expected_msg, as_guest) in [
        (
            "SealingHeld",
            E2eeStateV2::SealingHeld {
                workspace_id: ws_enc.clone(),
                epoch: Some(1),
            },
            "e2ee_workspace_locked",
            false,
        ),
        (
            "AwaitingKeys",
            E2eeStateV2::AwaitingKeys {
                workspace_id: ws_enc.clone(),
                epoch: Some(1),
            },
            "e2ee_workspace_locked",
            false,
        ),
        (
            "UpgradeRequired",
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws_enc.clone(),
                upgrade_required: "v99".to_string(),
            },
            "e2ee_upgrade_required",
            true,
        ),
    ] {
        runtime.set_workspace_read_only_for(&ws_enc, as_guest);
        e2ee.states_v2.write().insert(ws_enc.clone(), state);
        for (label, cmd) in mutating_commands(&ws_enc) {
            let err = runtime
                .execute(cmd)
                .await
                .expect_err(&format!("{state_label} must block {label}"));
            assert_eq!(
                err.kind,
                PortErrorKind::Forbidden,
                "{state_label}/{label}: {err:?}"
            );
            assert_eq!(err.message, expected_msg, "{state_label}/{label}: {err:?}");
        }
    }

    // 4. `publish_share` & `revoke_share` hard-reject `!Plaintext` (`Encrypted` + `Unlocked`, and `Unknown`).
    runtime.set_workspace_read_only_for(&ws_enc, false);
    e2ee.states_v2.write().insert(
        ws_enc.clone(),
        E2eeStateV2::Unlocked {
            workspace_id: ws_enc.clone(),
            genesis_hash: g,
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        },
    );
    for (action, payload) in [
        ("publish_share", json!({ "sessionId": "s-1" })),
        ("revoke_share", json!({ "shareId": "sh-1" })),
    ] {
        let enc_err = runtime
            .execute(ClientCommand::Session {
                action: action.to_string(),
                workspace_id: ws_enc.clone(),
                session_id: Some(SessionId("s-1".to_string())),
                turn_id: None,
                payload: payload.clone(),
            })
            .await
            .expect_err(&format!("Encrypted Unlocked must reject {action}"));
        assert_eq!(enc_err.kind, PortErrorKind::Forbidden);
        assert_eq!(enc_err.message, "e2ee_sharing_disabled");

        let ext_enc_err = runtime
            .execute(ClientCommand::Extended {
                namespace: "message".to_string(),
                action: action.to_string(),
                schema_version: 1,
                payload: json!({
                    "workspaceId": ws_enc.0,
                    "sessionId": "s-1",
                    "shareId": "sh-1",
                }),
            })
            .await
            .expect_err(&format!(
                "Extended(message, {action}) must reject Encrypted"
            ));
        assert_eq!(ext_enc_err.kind, PortErrorKind::Forbidden);
        assert_eq!(ext_enc_err.message, "e2ee_sharing_disabled");

        let unk_err = runtime
            .execute(ClientCommand::Session {
                action: action.to_string(),
                workspace_id: ws_unknown.clone(),
                session_id: Some(SessionId("s-1".to_string())),
                turn_id: None,
                payload,
            })
            .await
            .expect_err(&format!("Unknown workspace must fail closed on {action}"));
        assert_eq!(unk_err.kind, PortErrorKind::Forbidden);
        assert_eq!(unk_err.message, "e2ee_workspace_locked");
    }

    // 5. `RuntimeRpcMethod::access_class` fail-closed allowlists on `SessionSharing` & `SessionAutomation`.
    assert_eq!(
        RuntimeRpcMethod::SessionSharing.access_class(&json!({ "action": "read" })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::SessionSharing.access_class(&json!({ "action": "close" })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::SessionSharing.access_class(&json!({ "action": "publish" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );
    assert_eq!(
        RuntimeRpcMethod::SessionSharing.access_class(&json!({ "action": "unknown_share_op" })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );
    assert_eq!(
        RuntimeRpcMethod::SessionAutomation
            .access_class(&json!({ "command": { "action": "list" } })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::SessionAutomation
            .access_class(&json!({ "command": { "action": "settings" } })),
        RuntimeRpcAccessClass::ReadOnly
    );
    assert_eq!(
        RuntimeRpcMethod::SessionAutomation
            .access_class(&json!({ "command": { "action": "configure" } })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );
    assert_eq!(
        RuntimeRpcMethod::SessionAutomation
            .access_class(&json!({ "command": { "action": "future_op" } })),
        RuntimeRpcAccessClass::WorkspaceWrite
    );

    drop(std::fs::remove_dir_all(&dir));
}

/// Simulates production `LoroE2eeRuntimeEngine::open_inbound_bytes` unnormalized errors
/// (`upgrade_required:*`, `pending_wipe:*`, `revoked:*`, `Unavailable("e2ee workspace is locked")`,
/// `Internal("corrupt_custody")`) so any regression calling `open_namespace`/`enforce_workspace_gate`
/// ahead of `get_s2_workspace` or `check_workspace_e2ee_read_pregate` fails immediately.
struct ProdLikeCustodyE2eeEngine {
    modes: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states_v2: RwLock<BTreeMap<WorkspaceId, PortResult<Option<E2eeStateV2>>>>,
    lock_on_next_open_inbound: Mutex<std::collections::HashSet<WorkspaceId>>,
}

impl ProdLikeCustodyE2eeEngine {
    fn new() -> Self {
        Self {
            modes: RwLock::new(BTreeMap::new()),
            states_v2: RwLock::new(BTreeMap::new()),
            lock_on_next_open_inbound: Mutex::new(std::collections::HashSet::new()),
        }
    }
}

#[async_trait]
impl ClientE2eeEngine for ProdLikeCustodyE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.read().get(workspace_id).cloned()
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

    fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.modes
            .read()
            .get(workspace_id)
            .cloned()
            .unwrap_or(WorkspaceSecurityMode::Unknown)
    }

    async fn open_inbound_bytes(&self, ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        if self.lock_on_next_open_inbound.lock().remove(ws) {
            self.states_v2.write().insert(
                ws.clone(),
                Ok(Some(E2eeStateV2::Locked {
                    workspace_id: ws.clone(),
                    genesis_hash: Some("gen-mid-call-lock".to_string()),
                })),
            );
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "e2ee workspace is locked",
            ));
        }
        match self.workspace_security_mode(ws) {
            WorkspaceSecurityMode::Plaintext => Ok(bytes.to_vec()),
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!("workspace '{}' security mode is unverified", ws.0),
            )),
            WorkspaceSecurityMode::Encrypted { .. } => match self.state_v2(ws).await {
                Ok(Some(E2eeStateV2::Unlocked { .. } | E2eeStateV2::SealingHeld { .. })) => {
                    Ok(bytes.to_vec())
                }
                Ok(Some(E2eeStateV2::UpgradeRequired {
                    upgrade_required, ..
                })) => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!("upgrade_required:{upgrade_required}"),
                )),
                Ok(Some(E2eeStateV2::PendingWipe { wiped_reason, .. })) => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!("pending_wipe:{wiped_reason}"),
                )),
                Ok(Some(E2eeStateV2::Wiped { wiped_reason, .. })) => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!("revoked:{wiped_reason}"),
                )),
                Ok(Some(E2eeStateV2::Locked { .. })) => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "e2ee workspace is locked",
                )),
                Ok(_) => Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "e2ee workspace is locked or uninitialized",
                )),
                Err(err) => Err(err),
            },
        }
    }

    async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        match self.states_v2.read().get(workspace_id) {
            Some(Ok(state)) => Ok(state.clone()),
            Some(Err(err)) => Err(PortError::new(err.kind, err.message.clone())),
            None => Ok(None),
        }
    }
}

fn spawn_minimal_session_repo_server(
    server_io: tokio::io::DuplexStream,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        loop {
            let mut len_buf = [0u8; 4];
            if reader.read_exact(&mut len_buf).await.is_err() {
                break;
            }
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            let reply = match env.request {
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(json!({ "history": [] })).expect("doc"),
                    },
                },
                ClientRequest::RoostRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(json!({
                            "data": { "headers": [], "has_more": false }
                        }))
                        .expect("roost"),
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
            if let Ok(frame) = encode_length_prefixed(&reply) {
                drop(writer.write_all(&frame).await);
            }
        }
    })
}

/// Regression for `#435` P1-1 (`REQ-E2EE-26/28/29/30`):
/// `runtime_call(Some(&ws), "openSession" | "ensureSession" | "loadOlderSession", ...)` on BOTH
/// cold (`get_s2_workspace == None`) and warm attached (`get_s2_workspace == Some`) workspaces in
/// `UpgradeRequired`, `PendingWipe`, `Locked`, `Unknown`, and `CorruptCustody` MUST:
/// 1. Return exact canonical `PortErrorKind::Forbidden("e2ee_*")` (never raw `open_inbound_bytes`
///    errors or `Unavailable`),
/// 2. Emit ZERO spurious `E2eeStateEvent(Error)`, and
/// 3. When warm, route directly to `WorkspaceSessionCoordinator` so it halts/purges and broadcasts
///    `SessionEventPayload(offline, refused, reason="e2ee_*")`.
#[tokio::test]
async fn open_ensure_load_older_session_custody_routing_warm_and_cold_canonical_errors_and_broadcast()
 {
    let dir = std::env::temp_dir().join(format!("lody-rt-p1-1-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let (client_io, server_io) = duplex(65_536);
    let srv = spawn_minimal_session_repo_server(server_io);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ProdLikeCustodyE2eeEngine::new());
    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    struct CustodyScenario {
        label: &'static str,
        mode: WorkspaceSecurityMode,
        state_res: PortResult<Option<E2eeStateV2>>,
        expected_reason: &'static str,
        expected_http: Option<u64>,
    }

    let g = "a".repeat(64);
    let scenarios = [
        CustodyScenario {
            label: "UpgradeRequired",
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: g.clone(),
            },
            state_res: Ok(Some(E2eeStateV2::UpgradeRequired {
                workspace_id: WorkspaceId("placeholder".to_string()),
                upgrade_required: "v99".to_string(),
            })),
            expected_reason: "e2ee_upgrade_required",
            expected_http: None,
        },
        CustodyScenario {
            label: "PendingWipe",
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: g.clone(),
            },
            state_res: Ok(Some(E2eeStateV2::PendingWipe {
                workspace_id: WorkspaceId("placeholder".to_string()),
                wiped_reason: "device_removed".to_string(),
            })),
            expected_reason: "e2ee_device_revoked",
            expected_http: Some(403),
        },
        CustodyScenario {
            label: "Locked",
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: g.clone(),
            },
            state_res: Ok(Some(E2eeStateV2::Locked {
                workspace_id: WorkspaceId("placeholder".to_string()),
                genesis_hash: Some(g.clone()),
            })),
            expected_reason: "e2ee_workspace_locked",
            expected_http: None,
        },
        CustodyScenario {
            label: "Unknown",
            mode: WorkspaceSecurityMode::Unknown,
            state_res: Ok(None),
            expected_reason: "e2ee_workspace_locked",
            expected_http: None,
        },
        CustodyScenario {
            label: "CorruptCustody",
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: g.clone(),
            },
            state_res: Err(PortError::new(
                PortErrorKind::Internal,
                "corrupt_custody: sqlite page checksum failed",
            )),
            expected_reason: "e2ee_workspace_locked",
            expected_http: None,
        },
    ];

    let methods = ["openSession", "ensureSession", "loadOlderSession"];

    // Part A: Cold workspaces (`get_s2_workspace == None`) -> canonical `Forbidden("e2ee_*")` and
    // zero spurious `E2eeStateEvent(Error)`.
    for (idx, sc) in scenarios.iter().enumerate() {
        let label = sc.label;
        let expected_reason = sc.expected_reason;
        let ws_cold = WorkspaceId(format!("ws-cold-{idx}"));
        if !matches!(sc.mode, WorkspaceSecurityMode::Unknown) {
            e2ee.modes.write().insert(ws_cold.clone(), sc.mode.clone());
        }
        let adapted = match &sc.state_res {
            Ok(Some(E2eeStateV2::UpgradeRequired {
                upgrade_required, ..
            })) => Ok(Some(E2eeStateV2::UpgradeRequired {
                workspace_id: ws_cold.clone(),
                upgrade_required: upgrade_required.clone(),
            })),
            Ok(Some(E2eeStateV2::PendingWipe { wiped_reason, .. })) => {
                Ok(Some(E2eeStateV2::PendingWipe {
                    workspace_id: ws_cold.clone(),
                    wiped_reason: wiped_reason.clone(),
                }))
            }
            Ok(Some(E2eeStateV2::Locked { genesis_hash, .. })) => Ok(Some(E2eeStateV2::Locked {
                workspace_id: ws_cold.clone(),
                genesis_hash: genesis_hash.clone(),
            })),
            Ok(other) => Ok(other.clone()),
            Err(err) => Err(PortError::new(err.kind, err.message.clone())),
        };
        e2ee.states_v2.write().insert(ws_cold.clone(), adapted);
        assert!(runtime.get_s2_workspace(&ws_cold).is_none());

        for method in methods {
            let mut rx = runtime.event_bus.subscribe();
            let err = runtime
                .runtime_call(
                    Some(&ws_cold),
                    method,
                    json!({ "workspaceId": ws_cold.0, "sessionId": "s-cold" }),
                )
                .await
                .expect_err(&format!("cold {label}/{method} must fail closed"));
            assert_eq!(
                err.kind,
                PortErrorKind::Forbidden,
                "cold {label}/{method}: {err:?}"
            );
            assert_eq!(
                err.message, expected_reason,
                "cold {label}/{method}: {err:?}"
            );
            assert!(
                runtime.get_s2_workspace(&ws_cold).is_none(),
                "cold {label}/{method} must not attach S2 workspace"
            );
            while let Ok(ev) = rx.try_recv() {
                if let ClientEventKind::Runtime { event_json } = ev.kind
                    && let Ok(val) = serde_json::from_str::<serde_json::Value>(&event_json)
                {
                    assert!(
                        !(val["method"] == "e2eeState" && val["payload"]["state"] == "error"),
                        "cold {label}/{method} emitted spurious E2eeStateEvent(Error): {val}"
                    );
                }
            }
        }
    }

    // Part B: Warm attached workspaces (`get_s2_workspace == Some`) -> dispatches straight to
    // coordinator, returns canonical `Forbidden("e2ee_*")`, emits zero spurious
    // `E2eeStateEvent(Error)`, and broadcasts `SessionEventPayload(offline, refused, reason)`.
    for (s_idx, sc) in scenarios.iter().enumerate() {
        let label = sc.label;
        let expected_reason = sc.expected_reason;
        let expected_http = sc.expected_http;
        for (m_idx, method) in methods.iter().enumerate() {
            let ws_warm = WorkspaceId(format!("ws-warm-{s_idx}-{m_idx}"));
            e2ee.modes.write().insert(
                ws_warm.clone(),
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: g.clone(),
                },
            );
            e2ee.states_v2.write().insert(
                ws_warm.clone(),
                Ok(Some(E2eeStateV2::Unlocked {
                    workspace_id: ws_warm.clone(),
                    genesis_hash: g.clone(),
                    epoch: Some(1),
                    can_seal_writes: true,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                })),
            );
            runtime
                .runtime_call(
                    Some(&ws_warm),
                    "openSession",
                    json!({ "workspaceId": ws_warm.0, "sessionId": "s-warm" }),
                )
                .await
                .expect("warm openSession while unlocked");
            assert!(runtime.get_s2_workspace(&ws_warm).is_some());

            // Transition custody WITHOUT pre-latching `workspace_e2ee_halt`.
            if matches!(sc.mode, WorkspaceSecurityMode::Unknown) {
                e2ee.modes.write().remove(&ws_warm);
                e2ee.states_v2.write().remove(&ws_warm);
            } else {
                let adapted = match &sc.state_res {
                    Ok(Some(E2eeStateV2::UpgradeRequired {
                        upgrade_required, ..
                    })) => Ok(Some(E2eeStateV2::UpgradeRequired {
                        workspace_id: ws_warm.clone(),
                        upgrade_required: upgrade_required.clone(),
                    })),
                    Ok(Some(E2eeStateV2::PendingWipe { wiped_reason, .. })) => {
                        Ok(Some(E2eeStateV2::PendingWipe {
                            workspace_id: ws_warm.clone(),
                            wiped_reason: wiped_reason.clone(),
                        }))
                    }
                    Ok(Some(E2eeStateV2::Locked { genesis_hash, .. })) => {
                        Ok(Some(E2eeStateV2::Locked {
                            workspace_id: ws_warm.clone(),
                            genesis_hash: genesis_hash.clone(),
                        }))
                    }
                    Ok(other) => Ok(other.clone()),
                    Err(err) => Err(PortError::new(err.kind, err.message.clone())),
                };
                e2ee.states_v2.write().insert(ws_warm.clone(), adapted);
            }

            let mut rx = runtime.event_bus.subscribe();
            let err = runtime
                .runtime_call(
                    Some(&ws_warm),
                    method,
                    json!({ "workspaceId": ws_warm.0, "sessionId": "s-warm" }),
                )
                .await
                .expect_err(&format!("warm {label}/{method} must fail closed"));
            assert_eq!(
                err.kind,
                PortErrorKind::Forbidden,
                "warm {label}/{method}: {err:?}"
            );
            assert_eq!(
                err.message, expected_reason,
                "warm {label}/{method}: {err:?}"
            );

            let mut saw_refused_broadcast = false;
            while let Ok(ev) = rx.try_recv() {
                if let ClientEventKind::Runtime { event_json } = ev.kind
                    && let Ok(val) = serde_json::from_str::<serde_json::Value>(&event_json)
                {
                    assert!(
                        !(val["method"] == "e2eeState" && val["payload"]["state"] == "error"),
                        "warm {label}/{method} emitted spurious E2eeStateEvent(Error): {val}"
                    );
                    if val["method"] == "session"
                        && val["workspaceId"] == ws_warm.0
                        && val["payload"]["sessionId"] == "s-warm"
                        && let Some(raw_sess) = val["payload"]["session"].as_str()
                        && let Ok(sess) = serde_json::from_str::<serde_json::Value>(raw_sess)
                    {
                        let http_matches = match expected_http {
                            Some(code) => sess["historySync"]["httpStatus"] == json!(code),
                            None => sess["historySync"]["httpStatus"].is_null(),
                        };
                        if sess["status"] == "offline"
                            && sess["reason"] == expected_reason
                            && sess["historySync"]["phase"] == "refused"
                            && http_matches
                        {
                            saw_refused_broadcast = true;
                        }
                    }
                }
            }
            assert!(
                saw_refused_broadcast,
                "warm {label}/{method} MUST broadcast SessionEventPayload(offline, refused, reason={expected_reason})"
            );
        }
    }

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// Regression for `#524` #1 (P0):
/// (a) `Plaintext -> Encrypted` mode upgrade MUST NOT reuse a stale `Plaintext` `Namespace` on
///     `open_namespace` or `attach_workspace(ws, Some(Encrypted))`;
/// (b) Cold online `attach_workspace` MUST install a `Namespace` opened with
///     `remote_id: Some("default")` (NOT `remote: None`) into `session_sync` and `open_namespace`.
#[tokio::test]
async fn r11_p0_1_open_namespace_and_attach_workspace_match_exact_encryption_and_remote() {
    let dir = std::env::temp_dir().join(format!("lody-rt-r11-p0-1-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let created_rooms: Arc<Mutex<Vec<(String, EncryptionPolicy)>>> =
        Arc::new(Mutex::new(Vec::new()));
    let sync_remotes: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let created_rooms_srv = Arc::clone(&created_rooms);
    let sync_remotes_srv = Arc::clone(&sync_remotes);

    let (client_io, server_io) = duplex(65_536);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        loop {
            let mut len_buf = [0u8; 4];
            if reader.read_exact(&mut len_buf).await.is_err() {
                break;
            }
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            let reply = match env.request {
                ClientRequest::CreateRoom {
                    room, encryption, ..
                } => {
                    created_rooms_srv.lock().push((room.id, encryption));
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                        },
                    }
                }
                ClientRequest::SyncRooms { remote_id, .. } => {
                    sync_remotes_srv.lock().push(remote_id);
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::SyncReport {
                            tx_id: TxId(1),
                            pushed_frames: 0,
                            pulled_frames: 0,
                            blocked_rooms: 0,
                        },
                    }
                }
                ClientRequest::DocRead { .. } => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(json!({})).expect("doc"),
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
            if let Ok(frame) = encode_length_prefixed(&reply) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ProdLikeCustodyE2eeEngine::new());
    let mut profile = test_profile();
    profile.discovery.streams_sync_url = Some("https://streams.test.local".to_string());
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start online runtime");

    let ws = WorkspaceId("ws-r11-p0-1".to_string());
    let root_path = crate::rooms::wire_path_from_segments(&[])
        .expect("root path")
        .0;

    // (b) Cold online `attach_workspace` MUST store a `remote: Some("default")` `Namespace`.
    runtime
        .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("attach plaintext online");
    let coord = runtime
        .get_s2_workspace(&ws)
        .expect("session coordinator attached");
    assert!(
        coord
            .namespace_if_matches(&NamespaceOpenMeta {
                encrypted: false,
                remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            })
            .is_some(),
        "cold online attach_workspace must install remote=Some(default) Namespace"
    );
    assert!(
        coord
            .namespace_if_matches(&NamespaceOpenMeta {
                encrypted: false,
                remote_id: None,
            })
            .is_none(),
        "cold online attach_workspace must never keep remote=None Namespace"
    );

    let ns_plain = runtime
        .open_namespace(&ws)
        .await
        .expect("open plaintext ns");
    sync_remotes.lock().clear();
    created_rooms.lock().clear();
    let _ = ns_plain
        .doc("doc-plain-cold", None)
        .read(root_path.clone(), loro_repo_client::ReadMode::PullOnce)
        .await
        .expect("pull once plaintext");
    assert!(
        created_rooms
            .lock()
            .iter()
            .any(|(id, enc)| id == "doc-plain-cold" && *enc == EncryptionPolicy::Plaintext),
        "expected Plaintext CreateRoom, got {:?}",
        *created_rooms.lock()
    );
    assert!(
        sync_remotes
            .lock()
            .iter()
            .any(|r| r.as_deref() == Some(DEFAULT_REMOTE_ID)),
        "PullOnce on reused Namespace must issue SyncRooms with remote_id=Some(default), got {:?}",
        *sync_remotes.lock()
    );

    // (a) Upgrade `ws` from `Plaintext` -> `Encrypted`: both `open_namespace` (before re-attach)
    //     and `attach_workspace(ws, Some(Encrypted))` MUST return an `Encrypted` `Namespace`!
    let gen_hash = "a".repeat(64);
    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: gen_hash.clone(),
    };
    e2ee.states_v2.write().insert(
        ws.clone(),
        Ok(Some(E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: gen_hash,
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        })),
    );
    runtime
        .pin_workspace_mode(&ws, &enc_mode)
        .expect("upgrade pin to Encrypted");

    created_rooms.lock().clear();
    let ns_upgraded = runtime
        .open_namespace(&ws)
        .await
        .expect("open upgraded encrypted ns");
    let _ = ns_upgraded
        .doc("doc-after-pin-upgrade", None)
        .read(root_path.clone(), loro_repo_client::ReadMode::LocalOnly)
        .await
        .expect("read upgraded doc");
    assert!(
        created_rooms
            .lock()
            .iter()
            .any(|(id, enc)| id == "doc-after-pin-upgrade" && *enc == EncryptionPolicy::Encrypted),
        "open_namespace after Plaintext->Encrypted upgrade MUST use EncryptionPolicy::Encrypted, got {:?}",
        *created_rooms.lock()
    );

    runtime
        .attach_workspace(&ws, Some(enc_mode))
        .await
        .expect("re-attach encrypted");
    assert!(
        coord
            .namespace_if_matches(&NamespaceOpenMeta {
                encrypted: true,
                remote_id: Some(DEFAULT_REMOTE_ID.to_string()),
            })
            .is_some(),
        "attach_workspace(Encrypted) must update coordinator NamespaceOpenMeta to encrypted=true"
    );
    created_rooms.lock().clear();
    sync_remotes.lock().clear();
    let ns_reattached = runtime
        .open_namespace(&ws)
        .await
        .expect("open reattached encrypted ns");
    let _ = ns_reattached
        .doc("doc-after-attach-encrypted", None)
        .read(root_path, loro_repo_client::ReadMode::PullOnce)
        .await
        .expect("pull once encrypted");
    assert!(
        created_rooms.lock().iter().any(|(id, enc)| {
            id == "doc-after-attach-encrypted" && *enc == EncryptionPolicy::Encrypted
        }),
        "reused Namespace after attach_workspace(Encrypted) MUST use EncryptionPolicy::Encrypted, got {:?}",
        *created_rooms.lock()
    );
    assert!(
        sync_remotes
            .lock()
            .iter()
            .any(|r| r.as_deref() == Some(DEFAULT_REMOTE_ID)),
        "reused Namespace after attach_workspace(Encrypted) MUST retain remote_id=Some(default), got {:?}",
        *sync_remotes.lock()
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// Regression for `#525` #1: deterministic `pregate_workspace_write -> resolve_s1_s2_ctx` lock
/// window MUST normalize `Unavailable("e2ee workspace is locked")` to canonical
/// `Forbidden("e2ee_workspace_locked")` and return structured `NotSent`/`Rejected` for
/// `sendTurn`, `manageMessageQueue`, and `editSession` (and canonical `Forbidden` for
/// non-structured write RPCs like `renameSession`).
#[tokio::test]
async fn r11_p1_5_mid_call_lock_between_pregate_and_resolve_s1_s2_ctx_maps_to_structured_results() {
    let dir = std::env::temp_dir().join(format!("lody-rt-r11-p1-5-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let (client_io, server_io) = duplex(65_536);
    let srv = spawn_minimal_session_repo_server(server_io);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ProdLikeCustodyE2eeEngine::new());
    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let ws = WorkspaceId("ws-r11-p1-5-lock".to_string());
    let gen_hash = "b".repeat(64);
    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: gen_hash.clone(),
    };
    e2ee.verify_and_pin_mode(&ws, &enc_mode)
        .expect("pin encrypted");
    let arm_unlocked_then_lock = |e2ee: &ProdLikeCustodyE2eeEngine, ws: &WorkspaceId| {
        e2ee.states_v2.write().insert(
            ws.clone(),
            Ok(Some(E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: gen_hash.clone(),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            })),
        );
        e2ee.lock_on_next_open_inbound.lock().insert(ws.clone());
    };

    // 1. `sendTurn` -> structured `SendTurnResult::NotSent { reason: "e2ee_workspace_locked" }`.
    arm_unlocked_then_lock(&e2ee, &ws);
    let send_raw = runtime
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": "s-r11-lock",
                "id": "t-r11-lock",
                "machineId": "m-1",
                "text": "hello",
                "mcpServerIds": []
            }),
        )
        .await
        .expect("sendTurn must return structured NotSent, not raw Unavailable");
    let send_out: lody_mobile_projection::SendTurnResult =
        serde_json::from_value(send_raw).expect("decode SendTurnResult");
    assert_eq!(
        send_out,
        lody_mobile_projection::SendTurnResult::NotSent {
            reason: "e2ee_workspace_locked".to_string(),
            id: Some("t-r11-lock".to_string()),
        }
    );

    // 2. `manageMessageQueue` -> structured `ManageMessageQueueResult::Rejected`.
    arm_unlocked_then_lock(&e2ee, &ws);
    let mq_raw = runtime
        .runtime_call(
            Some(&ws),
            "manageMessageQueue",
            json!({
                "sessionId": "s-r11-lock",
                "userId": "u-test",
                "action": "save",
                "itemId": "q-1",
                "text": "updated"
            }),
        )
        .await
        .expect("manageMessageQueue must return structured Rejected, not raw Unavailable");
    let mq_out: lody_mobile_projection::ManageMessageQueueResult =
        serde_json::from_value(mq_raw).expect("decode ManageMessageQueueResult");
    assert_eq!(
        mq_out,
        lody_mobile_projection::ManageMessageQueueResult {
            state: lody_mobile_projection::ManageMessageQueueResultState::Rejected,
            reason: Some("e2ee_workspace_locked".to_string()),
        }
    );

    // 3. `editSession` -> structured `EditSessionResult::NotSent`.
    arm_unlocked_then_lock(&e2ee, &ws);
    let edit_raw = runtime
        .runtime_call(
            Some(&ws),
            "editSession",
            json!({
                "sessionId": "s-r11-lock",
                "userId": "u-test",
                "action": "read",
                "expectedUserTurnId": "u-1"
            }),
        )
        .await
        .expect("editSession must return structured NotSent, not raw Unavailable");
    let edit_out: lody_mobile_projection::EditSessionResult =
        serde_json::from_value(edit_raw).expect("decode EditSessionResult");
    assert_eq!(
        edit_out,
        lody_mobile_projection::EditSessionResult::NotSent {
            reason: "e2ee_workspace_locked".to_string(),
        }
    );

    // 4. Non-structured write RPC (`renameSession`) -> canonical `Forbidden("e2ee_workspace_locked")`.
    arm_unlocked_then_lock(&e2ee, &ws);
    let rename_err = runtime
        .runtime_call(
            Some(&ws),
            "renameSession",
            json!({
                "sessionId": "s-r11-lock",
                "title": "blocked"
            }),
        )
        .await
        .expect_err("renameSession must fail closed on mid-call lock");
    assert_eq!(rename_err.kind, PortErrorKind::Forbidden);
    assert_eq!(rename_err.message, "e2ee_workspace_locked");

    // 5. `forkSession` (`read` and `send`) -> canonical `Err(Forbidden("e2ee_workspace_locked"))`
    //    (NEVER `EditSessionResult::NotSent` with `"state": "not_sent"`).
    for action in ["read", "send"] {
        arm_unlocked_then_lock(&e2ee, &ws);
        let fork_err = runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "sourceSessionId": "s-r11-lock",
                    "sourceTurnId": "t-1",
                    "action": action
                }),
            )
            .await
            .expect_err("forkSession must fail with Forbidden on mid-call lock, never NotSent");
        assert_eq!(fork_err.kind, PortErrorKind::Forbidden);
        assert_eq!(fork_err.message, "e2ee_workspace_locked");
    }

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// Regression for `#531` P1-3: S2 RPCs on an already-attached workspace MUST NOT trigger
/// redundant `replace_namespace` (live `namespace_cancel` token & coordinator stay intact),
/// while explicit `attach_workspace` still rebinds when opening a fresh `Namespace`.
#[tokio::test]
async fn r12_p1_3_s2_rpcs_do_not_thrash_replace_namespace() {
    let dir = std::env::temp_dir().join(format!("lody-rt-r12-p1-3-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let (client_io, server_io) = duplex(65_536);
    let srv = spawn_minimal_session_repo_server(server_io);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ProdLikeCustodyE2eeEngine::new());
    let mut profile = test_profile();
    profile.discovery.streams_sync_url = Some("https://streams.test.local".to_string());
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start online runtime");

    let ws = WorkspaceId("ws-r12-p1-3-no-thrash".to_string());
    runtime
        .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("attach plaintext online");
    let coord = runtime
        .get_s2_workspace(&ws)
        .expect("session coordinator attached");
    let cancel_before = coord.namespace_cancel.lock().clone();
    assert!(!cancel_before.is_cancelled());

    // Repeated `ensure_s1_s2_workspace` and S2 RPCs MUST reuse the existing coordinator and
    // Namespace WITHOUT rotating `namespace_cancel` (`replace_namespace`).
    for _ in 0..3 {
        let (_, _, _, coord_after) = runtime
            .ensure_s1_s2_workspace(&ws)
            .await
            .expect("ensure_s1_s2_workspace");
        assert!(Arc::ptr_eq(&coord, &coord_after));
        assert!(
            !cancel_before.is_cancelled(),
            "ensure_s1_s2_workspace must not trigger redundant replace_namespace"
        );
    }
    drop(
        runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({ "sessionId": "s-r12-no-thrash" }),
            )
            .await,
    );
    assert!(
        !cancel_before.is_cancelled(),
        "S2 RPC on attached workspace must preserve live namespace_cancel & observers"
    );

    // Explicit `attach_workspace` (which opens a fresh Namespace) STILL rebinds.
    runtime
        .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("explicit re-attach");
    assert!(
        cancel_before.is_cancelled(),
        "explicit attach_workspace with fresh Namespace must still run replace_namespace"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// Regression for `#531` P1-4: `resolve_cold_send_not_sent_reason` MUST handle
/// `Unlocked { can_seal_writes: false }` and Guest/`read_only_offline` `SealingHeld` ->
/// `"workspace_read_only"` in lockstep with `resolve_canonical_forbidden_reason`.
#[tokio::test]
async fn r12_p1_4_resolve_cold_send_not_sent_reason_handles_unlocked_no_seal_and_guest_sealing_held()
 {
    let dir = std::env::temp_dir().join(format!("lody-rt-r12-p1-4-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let (client_io, server_io) = duplex(65_536);
    let srv = spawn_minimal_session_repo_server(server_io);
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ProdLikeCustodyE2eeEngine::new());
    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let ws = WorkspaceId("ws-r12-p1-4".to_string());
    let gen_hash = "c".repeat(64);
    e2ee.verify_and_pin_mode(
        &ws,
        &WorkspaceSecurityMode::Encrypted {
            genesis_hash: gen_hash.clone(),
        },
    )
    .expect("pin encrypted");

    // 1. `Unlocked { can_seal_writes: false }`: ReadWrite -> `e2ee_workspace_locked`, Guest -> `workspace_read_only`.
    e2ee.states_v2.write().insert(
        ws.clone(),
        Ok(Some(E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: gen_hash.clone(),
            epoch: Some(1),
            can_seal_writes: false,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        })),
    );
    runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
    assert_eq!(
        crate::rpc::turns::resolve_cold_send_not_sent_reason(
            &runtime,
            &ws,
            PortError::new(PortErrorKind::Unavailable, "pull_failed"),
        )
        .await,
        "e2ee_workspace_locked"
    );
    runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
    assert_eq!(
        crate::rpc::turns::resolve_cold_send_not_sent_reason(
            &runtime,
            &ws,
            PortError::new(PortErrorKind::Unavailable, "pull_failed"),
        )
        .await,
        "workspace_read_only"
    );

    // 2. `SealingHeld`: Guest -> `workspace_read_only`, ReadWrite -> `e2ee_sealing_held`,
    //    for both `Unavailable` custody fallback AND raw `Forbidden("e2ee_sealing_held...")`.
    e2ee.states_v2.write().insert(
        ws.clone(),
        Ok(Some(E2eeStateV2::SealingHeld {
            workspace_id: ws.clone(),
            epoch: Some(1),
        })),
    );
    assert_eq!(
        crate::rpc::turns::resolve_cold_send_not_sent_reason(
            &runtime,
            &ws,
            PortError::new(PortErrorKind::Unavailable, "pull_failed"),
        )
        .await,
        "workspace_read_only"
    );
    assert_eq!(
        crate::rpc::turns::resolve_cold_send_not_sent_reason(
            &runtime,
            &ws,
            PortError::new(PortErrorKind::Forbidden, "e2ee_sealing_held: epoch held"),
        )
        .await,
        "workspace_read_only"
    );
    runtime.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
    assert_eq!(
        crate::rpc::turns::resolve_cold_send_not_sent_reason(
            &runtime,
            &ws,
            PortError::new(PortErrorKind::Unavailable, "pull_failed"),
        )
        .await,
        "e2ee_sealing_held"
    );
    assert_eq!(
        crate::rpc::turns::resolve_cold_send_not_sent_reason(
            &runtime,
            &ws,
            PortError::new(PortErrorKind::Forbidden, "e2ee_sealing_held: epoch held"),
        )
        .await,
        "e2ee_sealing_held"
    );

    // 3. `read_only_offline: true` with `Unlocked { can_seal_writes: false }` -> `workspace_read_only`.
    runtime.stop().await.expect("stop");
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start offline");
    e2ee.states_v2.write().insert(
        ws.clone(),
        Ok(Some(E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: gen_hash,
            epoch: Some(1),
            can_seal_writes: false,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        })),
    );
    assert_eq!(
        crate::rpc::turns::resolve_cold_send_not_sent_reason(
            &runtime,
            &ws,
            PortError::new(PortErrorKind::Unavailable, "offline"),
        )
        .await,
        "workspace_read_only"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

/// Regression for `#531` P1-5: cold online `open_namespace` and failed `attach_workspace` MUST
/// leave `WorkspaceRemoteState::Degraded` (NEVER `Attached`) and `remote_configured_for == false`
/// so `try_promote_degraded_remote` can recover once `configure_workspace_remote` succeeds.
#[tokio::test]
async fn r12_p1_5_open_namespace_and_failed_attach_leave_degraded_for_promotion() {
    let dir = std::env::temp_dir().join(format!("lody-rt-r12-p1-5-{}", std::process::id()));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let fail_configure_remote = Arc::new(AtomicBool::new(false));
    let fail_flag_srv = Arc::clone(&fail_configure_remote);
    let (client_io, server_io) = duplex(65_536);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        loop {
            let mut len_buf = [0u8; 4];
            if reader.read_exact(&mut len_buf).await.is_err() {
                break;
            }
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            let reply = match env.request {
                ClientRequest::ConfigureRemote { .. } if fail_flag_srv.load(Ordering::Acquire) => {
                    ServerMessage::Err {
                        req_id: env.req_id,
                        error: RepoError::Storage("injected_configure_remote_error".into()),
                    }
                }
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
            if let Ok(frame) = encode_length_prefixed(&reply) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ProdLikeCustodyE2eeEngine::new());
    let mut profile = test_profile();
    profile.discovery.streams_sync_url = Some("https://streams.test.local".to_string());
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start online runtime");

    // (a) Unattached workspace MUST report `remote_configured_for == false`.
    let ws1 = WorkspaceId("ws-r12-p1-5-cold".to_string());
    e2ee.verify_and_pin_mode(&ws1, &WorkspaceSecurityMode::Plaintext)
        .expect("pin ws1 plaintext");
    assert!(!runtime.namespace_has_remote(&ws1));
    assert_eq!(runtime.effective_remote_id_for(&ws1), None);

    // Cold online `open_namespace` BEFORE `attach_workspace` MUST insert `Degraded` (not `Attached`).
    let _ns1 = runtime.open_namespace(&ws1).await.expect("open cold ns");
    {
        let guard = runtime.state.lock();
        let RuntimePhase::Running { workspaces, .. } = &*guard else {
            panic!("runtime must be running");
        };
        assert_eq!(
            workspaces.get(&ws1).map(|w| w.remote),
            Some(WorkspaceRemoteState::Degraded)
        );
    }
    assert!(!runtime.namespace_has_remote(&ws1));
    assert_eq!(runtime.effective_remote_id_for(&ws1), None);

    // `ensure_s1_workspace` attaches and promotes `ws1` to `Attached`.
    let _ = runtime
        .ensure_s1_workspace(&ws1)
        .await
        .expect("ensure_s1_workspace promotes cold ws1");
    assert!(runtime.namespace_has_remote(&ws1));
    assert_eq!(
        runtime.effective_remote_id_for(&ws1).as_deref(),
        Some(DEFAULT_REMOTE_ID)
    );

    // (b) Cold online `attach_workspace` whose `configure_workspace_remote` fails MUST leave
    //     `Degraded` so `try_promote_degraded_remote` can recover once the fault clears.
    let ws2 = WorkspaceId("ws-r12-p1-5-fail-attach".to_string());
    fail_configure_remote.store(true, Ordering::Release);
    let attach_err = runtime
        .attach_workspace(&ws2, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect_err("attach_workspace must fail when ConfigureRemote errors");
    assert!(
        attach_err
            .message
            .contains("injected_configure_remote_error"),
        "expected injected ConfigureRemote error, got {attach_err:?}"
    );
    {
        let guard = runtime.state.lock();
        let RuntimePhase::Running { workspaces, .. } = &*guard else {
            panic!("runtime must be running");
        };
        assert_eq!(
            workspaces.get(&ws2).map(|w| w.remote),
            Some(WorkspaceRemoteState::Degraded),
            "failed attach_workspace must leave Degraded, never Attached"
        );
    }
    assert!(!runtime.namespace_has_remote(&ws2));
    assert_eq!(runtime.effective_remote_id_for(&ws2), None);

    fail_configure_remote.store(false, Ordering::Release);
    let ns2 = runtime.open_namespace(&ws2).await.expect("open ws2 ns");
    let (_promoted_ns, promoted_cat) = runtime
        .try_promote_degraded_remote(&ws2, ns2)
        .await
        .expect("try_promote_degraded_remote must recover ws2");
    assert!(
        promoted_cat.is_some(),
        "try_promote_degraded_remote must promote ws2 from Degraded -> Attached"
    );
    assert!(runtime.namespace_has_remote(&ws2));
    assert_eq!(
        runtime.effective_remote_id_for(&ws2).as_deref(),
        Some(DEFAULT_REMOTE_ID)
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn e2ee_sinks_guard_plaintext_locked_and_handle_local_data_incompatible_and_encrypted_guest_role()
 {
    use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
    use crate::port::E2eeState;
    use lody_mobile_projection::{E2eeStateEvent, E2eeWorkspaceStateKind, OpenSessionParams};
    use loro_repo_client::NamespaceConfig;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
        encode_length_prefixed,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    type V1Sink = Arc<dyn Fn(E2eeState) + Send + Sync>;
    type RtSink = Arc<dyn Fn(E2eeStateEvent) + Send + Sync>;

    struct ControllableE2eeEngine {
        modes: Mutex<std::collections::HashMap<WorkspaceId, WorkspaceSecurityMode>>,
        states_v2: Mutex<std::collections::HashMap<WorkspaceId, E2eeStateV2>>,
        v1_sink: Mutex<Option<V1Sink>>,
        rt_sink: Mutex<Option<RtSink>>,
    }

    #[async_trait]
    impl ClientE2eeEngine for ControllableE2eeEngine {
        fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            self.modes.lock().get(workspace_id).cloned()
        }
        fn verify_and_pin_mode(
            &self,
            workspace_id: &WorkspaceId,
            next_mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            self.modes
                .lock()
                .insert(workspace_id.clone(), next_mode.clone());
            Ok(())
        }
        async fn seal_outbound_bytes(
            &self,
            _workspace_id: &WorkspaceId,
            plaintext: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(plaintext.to_vec())
        }
        async fn open_inbound_bytes(
            &self,
            _workspace_id: &WorkspaceId,
            payload: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(payload.to_vec())
        }
        fn attach_event_sink(&self, sink: Arc<dyn Fn(E2eeState) + Send + Sync>) {
            *self.v1_sink.lock() = Some(sink);
        }
        fn attach_runtime_event_sink(&self, sink: Arc<dyn Fn(E2eeStateEvent) + Send + Sync>) {
            *self.rt_sink.lock() = Some(sink);
        }
        async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            Ok(self.states_v2.lock().get(workspace_id).cloned())
        }
    }

    let (client_io, server_io) = duplex(128 * 1024);
    let srv_task = tokio::spawn(async move {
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
            let data = match env.request {
                ClientRequest::DocRead { .. } => RpcResult::DocSnapshot {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    value: serde_json::from_value(json!({
                        "history": [{
                            "id": "u-1",
                            "role": "user",
                            "status": "complete",
                            "finished": true,
                            "items": [{ "type": "text", "text": "hello" }]
                        }]
                    }))
                    .expect("doc"),
                },
                ClientRequest::RoostRead { .. } => RpcResult::DocSnapshot {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    value: serde_json::from_value(json!({
                        "data": { "headers": [], "has_more": false }
                    }))
                    .expect("roost"),
                },
                _ => RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg) {
                drop(writer.write_all(&frame).await);
            }
        }
    });

    let ws_plain = WorkspaceId("ws-plain-sink".to_string());
    let ws_enc = WorkspaceId("ws-enc-sink".to_string());
    let sid = lody_ports::SessionId("s-1".to_string());

    let e2ee = Arc::new(ControllableE2eeEngine {
        modes: Mutex::new(std::collections::HashMap::from([
            (ws_plain.clone(), WorkspaceSecurityMode::Plaintext),
            (
                ws_enc.clone(),
                WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "c".repeat(64),
                },
            ),
        ])),
        states_v2: Mutex::new(std::collections::HashMap::from([(
            ws_enc.clone(),
            E2eeStateV2::SealingHeld {
                workspace_id: ws_enc.clone(),
                epoch: Some(1),
            },
        )])),
        v1_sink: Mutex::new(None),
        rt_sink: Mutex::new(None),
    });

    let profile = test_profile();
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let dir = std::env::temp_dir().join(format!("lody-sink-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp test dir");
    let runtime = LodyClientRuntime::new(
        Arc::clone(&repo_client),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let ns_plain = repo_client.namespace(&ws_plain.0, NamespaceConfig::default());
    let coord_plain = runtime
        .session_sync
        .ensure_workspace(&ws_plain, ns_plain, None, false);
    coord_plain
        .open_session(
            OpenSessionParams {
                session_id: sid.0.clone(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        )
        .await
        .expect("open plaintext session");

    // 1. V1 `E2eeState::Locked` on a Plaintext workspace MUST NOT halt or purge the session.
    let v1_sink = e2ee.v1_sink.lock().clone().expect("v1 sink attached");
    v1_sink(E2eeState::Locked {
        workspace_id: ws_plain.clone(),
    });
    let (plain_synced, plain_doc, _) = coord_plain
        .session_doc_and_roost_snapshot(&sid)
        .expect("plaintext session still tracked");
    assert!(
        plain_synced,
        "V1 Locked must not halt a Plaintext workspace"
    );
    assert!(
        plain_doc.is_some(),
        "V1 Locked must not purge a Plaintext workspace cache"
    );

    // 2. Runtime event `Error { reason: "local_data_incompatible" }` MUST halt & purge encrypted sessions.
    let ns_enc = repo_client.namespace(&ws_enc.0, NamespaceConfig::default());
    let coord_enc = runtime
        .session_sync
        .ensure_workspace(&ws_enc, ns_enc, None, false);
    coord_enc
        .open_session(
            OpenSessionParams {
                session_id: sid.0.clone(),
                history_start: None,
                history_anchor_id: None,
            },
            true,
        )
        .await
        .expect("open encrypted session");
    let rt_sink = e2ee.rt_sink.lock().clone().expect("rt sink attached");
    rt_sink(E2eeStateEvent {
        workspace_id: ws_enc.0.clone(),
        state: E2eeWorkspaceStateKind::Error,
        genesis_hash: None,
        epoch: None,
        device_id: None,
        safety_number: None,
        reason: Some("local_data_incompatible".to_string()),
        requires_recovery: None,
    });
    let (enc_synced, enc_doc, enc_roost) = coord_enc
        .session_doc_and_roost_snapshot(&sid)
        .expect("encrypted session tracked");
    assert!(
        !enc_synced && enc_doc.is_none() && enc_roost.is_empty(),
        "local_data_incompatible runtime event must halt and purge encrypted cache"
    );

    // 3. Unlocked encrypted Guest (`SealingHeld` + `ReadOnlyRole`) receives `workspace_read_only`,
    //    whereas `UpgradeRequired` still precedes `workspace_read_only`.
    runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
    let guest_err = runtime
        .runtime_call(
            Some(&ws_enc),
            "renameSession",
            json!({ "workspaceId": ws_enc.0, "sessionId": "s-1", "title": "x" }),
        )
        .await
        .expect_err("encrypted guest write must be refused");
    assert_eq!(guest_err.kind, PortErrorKind::Forbidden);
    assert_eq!(guest_err.message, "workspace_read_only");

    e2ee.states_v2.lock().insert(
        ws_enc.clone(),
        E2eeStateV2::UpgradeRequired {
            workspace_id: ws_enc.clone(),
            upgrade_required: "v99".to_string(),
        },
    );
    let upgrade_err = runtime
        .runtime_call(
            Some(&ws_enc),
            "renameSession",
            json!({ "workspaceId": ws_enc.0, "sessionId": "s-1", "title": "x" }),
        )
        .await
        .expect_err("upgrade_required must win over workspace_read_only");
    assert_eq!(upgrade_err.kind, PortErrorKind::Forbidden);
    assert_eq!(upgrade_err.message, "e2ee_upgrade_required");

    runtime.session_sync.stop_all();
    srv_task.abort();
    drop(std::fs::remove_dir_all(&dir));
}
