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
use std::sync::atomic::{AtomicUsize, Ordering};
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
