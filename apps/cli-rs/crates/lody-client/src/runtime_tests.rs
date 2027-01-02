#![expect(clippy::disallowed_methods, reason = "test helper task")]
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
                                receiving_held: false,
                            },
                        }
                    }
                }
                _ => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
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
}

impl ProdLikeCustodyE2eeEngine {
    fn new() -> Self {
        Self {
            modes: RwLock::new(BTreeMap::new()),
            states_v2: RwLock::new(BTreeMap::new()),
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
                        receiving_held: false,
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

/// Regression (PR-3B-1 P1-2): `open_namespace` MUST:
/// 1. Preserve `WorkspaceRemoteState::Degraded` written concurrently while `register_auth_provider`
///    is awaiting (never overwrite `Degraded` back to `Attached`).
/// 2. Converge concurrent `open_namespace` callers onto a single shared `Namespace` handle so
///    `is_receive_halted()` flips in lockstep with zero split-handle wedging.
#[tokio::test]
async fn open_namespace_reuses_handle_and_preserves_degraded_remote_state() {
    let dir = std::env::temp_dir().join(format!("lody-rt-open-ns-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let (client_io, mut server_io) = duplex(64 * 1024);

    let (reg_entered_tx, reg_entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (reg_release_tx, reg_release_rx) = tokio::sync::oneshot::channel::<()>();
    let srv = tokio::spawn(async move {
        let mut reg_entered = Some(reg_entered_tx);
        let mut reg_release = Some(reg_release_rx);
        loop {
            let mut len_buf = [0u8; 4];
            if server_io.read_exact(&mut len_buf).await.is_err() {
                break;
            }
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if server_io.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            if matches!(env.request, ClientRequest::RegisterAuthProvider { .. }) {
                if let Some(tx) = reg_entered.take() {
                    tx.send(()).expect("notify entered RegisterAuthProvider");
                }
                if let Some(rx) = reg_release.take() {
                    drop(rx.await);
                }
            }
            let reply = ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            };
            let Ok(frame) = encode_length_prefixed(&reply) else {
                break;
            };
            if server_io.write_all(&frame).await.is_err() {
                break;
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ReentrancyCheckedE2eeEngine::new());
    let ws = WorkspaceId("ws-open-ns-degraded".to_string());
    e2ee.modes
        .write()
        .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);

    let profile = test_profile();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        e2ee,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    // 1. Task A runs `open_namespace(&ws)` on a cold workspace (inserting placeholder), then
    //    pauses inside `register_auth_provider().await`.
    let rt_a = Arc::clone(&runtime);
    let ws_a = ws.clone();
    let task_a = tokio::spawn(async move { rt_a.open_namespace(&ws_a).await });
    reg_entered_rx
        .await
        .expect("open_namespace must reach RegisterAuthProvider");

    // Simulate concurrent `attach_workspace` encountering a transient remote failure and marking
    // `WorkspaceRemoteState::Degraded` while Task A is awaiting `register_auth_provider`.
    {
        let mut guard = runtime.state.lock();
        if let RuntimePhase::Running { workspaces, .. } = &mut *guard
            && let Some(entry) = workspaces.get_mut(&ws)
        {
            entry.remote = WorkspaceRemoteState::Degraded;
        }
    }
    reg_release_tx
        .send(())
        .expect("release RegisterAuthProvider");
    let ns_a = task_a
        .await
        .expect("task_a join")
        .expect("open_namespace succeeds");

    // `w.remote` MUST remain `Degraded` (NOT overwritten to `Attached`)!
    {
        let guard = runtime.state.lock();
        match &*guard {
            RuntimePhase::Running { workspaces, .. } => {
                assert_eq!(
                    workspaces.get(&ws).map(|w| w.remote),
                    Some(WorkspaceRemoteState::Degraded),
                    "inserted_placeholder must never clobber Degraded back to Attached"
                );
            }
            RuntimePhase::Stopped => panic!("runtime unexpectedly stopped"),
        }
    }

    // 2. Concurrent `open_namespace` calls converge onto the exact same shared `NamespaceState`.
    let (ns_b, ns_c) = tokio::join!(runtime.open_namespace(&ws), runtime.open_namespace(&ws));
    let ns_b = ns_b.expect("ns_b");
    let ns_c = ns_c.expect("ns_c");
    ns_b.set_receive_halted(true);
    assert!(ns_a.is_receive_halted());
    assert!(ns_c.is_receive_halted());
    assert!(runtime.is_workspace_receive_halted(&ws));
    ns_c.set_receive_halted(false);
    assert!(!ns_a.is_receive_halted());
    assert!(!ns_b.is_receive_halted());
    assert!(!runtime.is_workspace_receive_halted(&ws));

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[test]
fn desktop_e2ee_lifecycle_actions_are_exempt_from_workspace_content_write_pregate() {
    let desktop_actions = [
        "desktop_prepare_creation",
        "desktop_record_created",
        "desktop_open",
        "desktop_close",
        "desktop_status",
        "desktop_refresh",
        "desktop_read_identity",
        "desktop_upgrade_halt",
        "desktop_ingest_ledger_records",
        "desktop_ledger_view",
        "desktop_reset_identity",
    ];
    for action in desktop_actions {
        let parsed = lody_ports::E2eeAction::parse_wire(action).expect("known desktop action");
        assert!(
            is_e2ee_workspace_gate_exempt(parsed),
            "desktop E2EE lifecycle action '{action}' must not be blocked by workspace write pre-gate"
        );
        let cmd = ClientCommand::E2ee {
            action: action.to_string(),
            workspace_id: WorkspaceId("ws-unpinned-fresh".to_string()),
            payload: serde_json::json!({}),
        };
        assert!(
            !is_read_only_blocked_command(&cmd),
            "desktop E2EE lifecycle action '{action}' must stay callable in read-only/unpinned state"
        );
    }
    // Mutating workspace content / remote RPC actions MUST stay gated.
    for gated in [
        "write_device_note",
        "rpc_secret_send",
        "agent_config",
        "unknown_e2ee_op",
    ] {
        assert!(
            !lody_ports::E2eeAction::parse_wire(gated).is_some_and(is_e2ee_workspace_gate_exempt),
            "mutating/unknown action '{gated}' must stay write-gated"
        );
        let cmd = ClientCommand::E2ee {
            action: gated.to_string(),
            workspace_id: WorkspaceId("ws-unpinned-fresh".to_string()),
            payload: serde_json::json!({}),
        };
        assert!(
            is_read_only_blocked_command(&cmd),
            "mutating/unknown action '{gated}' must remain read-only blocked"
        );
    }
}

#[tokio::test]
async fn workspace_status_reports_multiple_attached_workspaces_independently_of_active_workspace() {
    let dir = std::env::temp_dir().join(format!(
        "lody-client-multi-ws-status-{}",
        std::process::id()
    ));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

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
                    receiving_held: false,
                },
            };
            if let Ok(encoded) = encode_length_prefixed(&reply) {
                drop(writer.write_all(&encoded).await);
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ReentrancyCheckedE2eeEngine::new());
    let ws_a = WorkspaceId("ws-a".to_string());
    let ws_b = WorkspaceId("ws-b".to_string());
    let ws_c = WorkspaceId("ws-c".to_string());
    for ws in [&ws_a, &ws_b, &ws_c] {
        e2ee.modes
            .write()
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
    }

    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        e2ee,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws_a.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    // Attach ws-b without replacing active_workspace (which remains ws-a).
    let attach_reply = runtime
        .execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(ws_b.clone()),
            payload: json!({}),
        })
        .await
        .expect("attach ws-b");
    assert!(matches!(attach_reply, ClientReply::Json { .. }));
    assert_eq!(runtime.active_workspace(), Some(ws_a.clone()));
    assert_eq!(
        runtime.attached_workspaces(),
        vec![ws_a.clone(), ws_b.clone()]
    );

    // Status for ws-b reports attached=true even though activeWorkspace is ws-a.
    let status_b = runtime
        .execute(ClientCommand::Workspace {
            action: "status".to_string(),
            workspace_id: Some(ws_b.clone()),
            payload: json!({}),
        })
        .await
        .expect("status ws-b");
    let ClientReply::Json { data: data_b, .. } = status_b else {
        panic!("expected json reply for ws-b status");
    };
    assert_eq!(data_b["workspaceId"], "ws-b");
    assert_eq!(data_b["attached"], true);
    assert_eq!(data_b["activeWorkspace"], "ws-a");
    assert_eq!(data_b["attachedWorkspaces"], json!(["ws-a", "ws-b"]));

    // Unattached ws-c reports attached=false while attachedWorkspaces keeps [ws-a, ws-b].
    let status_c = runtime
        .execute(ClientCommand::Workspace {
            action: "status".to_string(),
            workspace_id: Some(ws_c.clone()),
            payload: json!({}),
        })
        .await
        .expect("status ws-c");
    let ClientReply::Json { data: data_c, .. } = status_c else {
        panic!("expected json reply for ws-c status");
    };
    assert_eq!(data_c["workspaceId"], "ws-c");
    assert_eq!(data_c["attached"], false);
    assert_eq!(data_c["attachedWorkspaces"], json!(["ws-a", "ws-b"]));

    // Detaching ws-a removes ws-a while preserving ws-b as attached.
    drop(
        runtime
            .execute(ClientCommand::Workspace {
                action: "detach".to_string(),
                workspace_id: Some(ws_a.clone()),
                payload: json!({}),
            })
            .await
            .expect("detach ws-a"),
    );
    assert!(!runtime.is_workspace_attached(&ws_a));
    assert!(runtime.is_workspace_attached(&ws_b));
    assert_eq!(runtime.attached_workspaces(), vec![ws_b]);

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn failed_attach_does_not_report_placeholder_as_attached_and_doc_bridge_enforces_doc_guards()
{
    let dir = std::env::temp_dir().join(format!(
        "lody-client-attach-placeholder-and-doc-guard-{}",
        std::process::id()
    ));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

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
                    receiving_held: false,
                },
            };
            if let Ok(encoded) = encode_length_prefixed(&reply) {
                drop(writer.write_all(&encoded).await);
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ReentrancyCheckedE2eeEngine::new());
    let ws_placeholder = WorkspaceId("ws-placeholder".to_string());
    let ws_offline = WorkspaceId("ws-offline".to_string());
    for ws in [&ws_placeholder, &ws_offline] {
        e2ee.modes
            .write()
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
    }

    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        e2ee,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start offline runtime");

    // Calling open_namespace inserts a namespace placeholder in `workspaces`,
    // which MUST NOT be reported as attached before `attach_workspace` completes.
    drop(
        runtime
            .open_namespace(&ws_placeholder)
            .await
            .expect("open_namespace placeholder"),
    );
    assert!(!runtime.is_workspace_attached(&ws_placeholder));
    assert!(runtime.attached_workspaces().is_empty());

    let status_placeholder = runtime
        .execute(ClientCommand::Workspace {
            action: "status".to_string(),
            workspace_id: Some(ws_placeholder.clone()),
            payload: json!({}),
        })
        .await
        .expect("status placeholder");
    let ClientReply::Json {
        data: placeholder_data,
        ..
    } = status_placeholder
    else {
        panic!("expected json reply");
    };
    assert_eq!(placeholder_data["attached"], false);
    assert_eq!(placeholder_data["attachedWorkspaces"], json!([]));

    // Completing attach_workspace in offline/local-only mode marks the workspace attached.
    drop(
        runtime
            .attach_workspace(&ws_offline, None)
            .await
            .expect("attach offline workspace"),
    );
    assert!(runtime.is_workspace_attached(&ws_offline));
    assert_eq!(runtime.attached_workspaces(), vec![ws_offline.clone()]);

    // ExternalDocBridgePort rejects session-scoped and preview-comment docs fail-closed.
    for forbidden_doc in ["session-abc", "preview-comment-abc"] {
        let scoped = format!("ws::{}::{forbidden_doc}", ws_offline.0);
        let open_err = runtime
            .doc_bridge()
            .open_doc(&scoped)
            .await
            .expect_err("session-scoped open must be forbidden");
        assert_eq!(open_err.kind, PortErrorKind::Forbidden);
        let sub_err = runtime
            .doc_bridge()
            .subscribe_updates(&scoped)
            .await
            .expect_err("session-scoped subscribe must be forbidden");
        assert_eq!(sub_err.kind, PortErrorKind::Forbidden);
        let write_err = runtime
            .doc_bridge()
            .apply_local_update(&scoped, vec![1, 2, 3])
            .await
            .expect_err("session-scoped write must be forbidden");
        assert_eq!(write_err.kind, PortErrorKind::Forbidden);
    }

    // ExternalDocBridgePort enforces WorkspaceRolePolicy::ReadOnlyRole on writes.
    runtime.set_workspace_read_only_for(&ws_offline, true);
    let ro_err = runtime
        .doc_bridge()
        .apply_local_update(&format!("ws::{}::today-2026-12-22", ws_offline.0), vec![1])
        .await
        .expect_err("read-only workspace write must be forbidden");
    assert_eq!(ro_err.kind, PortErrorKind::Forbidden);
    assert_eq!(ro_err.message, "workspace_read_only");

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn doc_bridge_counts_openers_so_closing_one_window_keeps_doc_open_for_other() {
    use base64::Engine as _;

    let dir = std::env::temp_dir().join(format!(
        "lody-client-doc-bridge-openers-{}",
        std::process::id()
    ));
    drop(std::fs::remove_dir_all(&dir));
    std::fs::create_dir_all(&dir).expect("create temp dir");

    let (client_io, server_io) = duplex(64 * 1024);
    let srv = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        let mut tx = 0u64;
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            tx += 1;
            let data = match env.request {
                ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
                    bytes_b64: base64::engine::general_purpose::STANDARD.encode([1u8, 2, 3]),
                },
                ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                    sub_id: tx,
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    snapshot: loro_repo_client::loro_repo_types::WireValue::default(),
                },
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            };
            let reply = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(encoded) = encode_length_prefixed(&reply) {
                drop(writer.write_all(&encoded).await);
            }
        }
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let e2ee = Arc::new(ReentrancyCheckedE2eeEngine::new());
    let ws = WorkspaceId("ws-shared-doc".to_string());
    e2ee.modes
        .write()
        .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);

    let profile = test_profile();
    let runtime = LodyClientRuntime::new(
        repo_client,
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        e2ee,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    );
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start offline runtime");
    drop(runtime.attach_workspace(&ws, None).await.expect("attach"));

    let scoped = format!("ws::{}::today-shared", ws.0);
    // Two connections open and subscribe to the same document.
    let _snap1 = runtime
        .doc_bridge()
        .open_doc(&scoped)
        .await
        .expect("opener 1 open");
    let _rx1 = runtime
        .doc_bridge()
        .subscribe_updates(&scoped)
        .await
        .expect("opener 1 subscribe");

    let snap2 = runtime
        .doc_bridge()
        .open_doc(&scoped)
        .await
        .expect("opener 2 open");
    assert_eq!(snap2, vec![1u8, 2, 3]);
    let mut rx2 = runtime
        .doc_bridge()
        .subscribe_updates(&scoped)
        .await
        .expect("opener 2 subscribe");

    // Closing opener 1 must NOT close the document or drop opener 2's receiver.
    runtime
        .doc_bridge()
        .close_doc(&scoped)
        .await
        .expect("opener 1 close");
    assert!(
        runtime.lody_doc_bridge().last_tx_id(&scoped).is_some(),
        "doc entry must remain open while second opener holds it"
    );
    assert!(
        matches!(
            rx2.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ),
        "second opener's update receiver must stay open"
    );

    // Closing opener 2 drops the last reference and closes the document and forwarder.
    runtime
        .doc_bridge()
        .close_doc(&scoped)
        .await
        .expect("opener 2 close");
    assert!(
        runtime.lody_doc_bridge().last_tx_id(&scoped).is_none(),
        "doc entry must be removed after last opener closes"
    );
    assert!(
        matches!(
            rx2.recv().await,
            Err(tokio::sync::broadcast::error::RecvError::Closed)
        ),
        "update receiver must close after last opener closes"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn a_local_workspace_opens_unverified_and_never_gets_a_remote() {
    let dir = std::env::temp_dir().join(format!("lody-rt-local-ws-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let (client_io, mut server_io) = duplex(64 * 1024);
    let remotes = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen = Arc::clone(&remotes);
    let srv = tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        while server_io.read_exact(&mut len_buf).await.is_ok() {
            let mut body = vec![0u8; u32::from_be_bytes(len_buf) as usize];
            if server_io.read_exact(&mut body).await.is_err() {
                break;
            }
            let env = decode_json_body::<ClientEnvelope>(&body).expect("decode request");
            if let ClientRequest::ConfigureRemote { namespace, .. } = &env.request {
                seen.lock().push(namespace.clone());
            }
            let frame = encode_length_prefixed(&ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            })
            .expect("encode reply");
            if server_io.write_all(&frame).await.is_err() {
                break;
            }
        }
    });

    let mut profile = test_profile();
    profile.discovery.streams_sync_url = Some("https://streams.lody.ai".to_string());
    let e2ee = Arc::new(crate::e2ee::PlaintextStubE2eeEngine::new());
    let runtime = Arc::new(LodyClientRuntime::new(
        RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        ),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    let local = WorkspaceId("lw_notes".to_string());
    let cloud = WorkspaceId("ws-cloud".to_string());
    runtime
        .ensure_workspace_connected(&local, None)
        .await
        .expect("no server has to vouch for a local workspace");
    assert!(runtime.is_workspace_connected(&local));
    assert!(!runtime.namespace_has_remote(&local));

    runtime
        .ensure_workspace_connected(&cloud, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("connect the cloud workspace");
    assert!(runtime.namespace_has_remote(&cloud));
    assert!(!runtime.is_workspace_attached(&cloud));
    let mut events = runtime.event_bus().subscribe();
    assert!(
        runtime
            .connected_write_context(&local, "u-test")
            .await
            .is_err()
    );
    assert!(
        runtime
            .connected_write_context(&cloud, "other")
            .await
            .is_err()
    );
    assert!(runtime.get_s2_workspace(&cloud).is_none());
    let (_, catalog, session) = runtime
        .connected_write_context(&cloud, "u-test")
        .await
        .unwrap();
    let (_, next_catalog, next_session) = runtime
        .connected_write_context(&cloud, "u-test")
        .await
        .unwrap();
    assert!(Arc::ptr_eq(&catalog, &next_catalog));
    assert!(Arc::ptr_eq(&session, &next_session));
    assert!(session.is_remote_configured());
    assert!(!runtime.is_workspace_attached(&cloud));
    assert!(runtime.active_workspace().is_none());
    runtime.set_workspace_read_only_for(&cloud, true);
    assert!(
        runtime
            .connected_write_context(&cloud, "u-test")
            .await
            .is_err()
    );
    runtime.set_workspace_read_only_for(&cloud, false);
    runtime.detach_workspace(&cloud).unwrap();
    assert!(
        runtime
            .connected_write_context(&cloud, "u-test")
            .await
            .is_err()
    );
    assert!(runtime.get_s2_workspace(&cloud).is_none());
    // The first write must not look like a workspace replacement to live
    // windows. An actual detach must still invalidate those same windows.
    loop {
        match events.try_recv().expect("missing detach event").kind {
            ClientEventKind::Catalog(CatalogEvent::WorkspaceAttached { .. }) => {
                panic!("first input invalidated its own reader");
            }
            ClientEventKind::Catalog(CatalogEvent::WorkspaceDetached { workspace_id }) => {
                assert_eq!(workspace_id, cloud);
                break;
            }
            _ => {}
        }
    }
    assert_eq!(*remotes.lock(), vec![cloud.0]);

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}
#[tokio::test]
async fn ensure_workspace_connected_locks_per_workspace_and_serializes_same_workspace() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::watch;

    struct PausingModeE2eeEngine {
        pause_ws: Mutex<Option<WorkspaceId>>,
        entered: watch::Sender<u64>,
        release: watch::Sender<u64>,
        resolve_calls: Mutex<Vec<WorkspaceId>>,
    }

    #[async_trait]
    impl ClientE2eeEngine for PausingModeE2eeEngine {
        async fn resolve_unknown_mode(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
            self.resolve_calls.lock().push(workspace_id.clone());
            let should_pause = self.pause_ws.lock().as_ref() == Some(workspace_id);
            if should_pause {
                let mut release_rx = self.release.subscribe();
                let target_release = *release_rx.borrow_and_update() + 1;
                self.entered.send_modify(|n| *n += 1);
                drop(release_rx.wait_for(|v| *v >= target_release).await);
            }
            Ok(())
        }

        fn pinned_mode(&self, _workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(WorkspaceSecurityMode::Plaintext)
        }

        fn verify_and_pin_mode(
            &self,
            _workspace_id: &WorkspaceId,
            _next_mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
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
    }

    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let dir = std::env::temp_dir().join(format!(
        "lody-rt-per-ws-lock-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let (client_io, mut server_io) = duplex(64 * 1024);
    let remotes = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_remotes = Arc::clone(&remotes);
    let srv = tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        while server_io.read_exact(&mut len_buf).await.is_ok() {
            let mut body = vec![0u8; u32::from_be_bytes(len_buf) as usize];
            if server_io.read_exact(&mut body).await.is_err() {
                break;
            }
            let env = decode_json_body::<ClientEnvelope>(&body).expect("decode request");
            if let ClientRequest::ConfigureRemote { namespace, .. } = &env.request {
                seen_remotes.lock().push(namespace.clone());
            }
            let frame = encode_length_prefixed(&ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            })
            .expect("encode reply");
            if server_io.write_all(&frame).await.is_err() {
                break;
            }
        }
    });

    let ws_a = WorkspaceId("ws-lock-a".to_string());
    let ws_b = WorkspaceId("ws-lock-b".to_string());
    let ws_same = WorkspaceId("ws-lock-same".to_string());

    let (entered_tx, mut entered_rx) = watch::channel(0u64);
    let (release_tx, _release_rx) = watch::channel(0u64);
    let e2ee = Arc::new(PausingModeE2eeEngine {
        pause_ws: Mutex::new(Some(ws_a.clone())),
        entered: entered_tx,
        release: release_tx.clone(),
        resolve_calls: Mutex::new(Vec::new()),
    });

    let mut profile = test_profile();
    profile.discovery.streams_sync_url = Some("https://streams.lody.ai".to_string());
    let runtime = Arc::new(LodyClientRuntime::new(
        RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        ),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    // 1. Different workspaces connect concurrently: ws-b completes while ws-a is paused.
    let rt_a = Arc::clone(&runtime);
    let ws_a_task = ws_a.clone();
    let task_a =
        tokio::spawn(async move { rt_a.ensure_workspace_connected(&ws_a_task, None).await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        entered_rx.wait_for(|n| *n >= 1),
    )
    .await
    .expect("ws-a entered resolve_unknown_mode")
    .expect("entered watch alive");

    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        runtime.ensure_workspace_connected(&ws_b, None),
    )
    .await
    .expect("ws-b must not be blocked by ws-a")
    .expect("ws-b connected");
    assert!(runtime.namespace_has_remote(&ws_b));
    assert!(!runtime.is_workspace_connected(&ws_a));

    release_tx.send_modify(|n| *n += 1);
    task_a
        .await
        .expect("join ws-a")
        .expect("ws-a connected after release");
    assert!(runtime.namespace_has_remote(&ws_a));

    // 2. Concurrent callers for the same workspace serialize and connect once.
    *e2ee.pause_ws.lock() = Some(ws_same.clone());
    e2ee.resolve_calls.lock().clear();
    remotes.lock().clear();

    let entered_before = *entered_rx.borrow_and_update();
    let rt_s1 = Arc::clone(&runtime);
    let ws_s1 = ws_same.clone();
    let rt_s2 = Arc::clone(&runtime);
    let ws_s2 = ws_same.clone();
    let task_s1 = tokio::spawn(async move { rt_s1.ensure_workspace_connected(&ws_s1, None).await });
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        entered_rx.wait_for(|n| *n > entered_before),
    )
    .await
    .expect("first ws-same caller entered resolve_unknown_mode")
    .expect("entered watch alive");

    let lock_ref = runtime.workspace_connect_lock(&ws_same);
    let task_s2 = tokio::spawn(async move { rt_s2.ensure_workspace_connected(&ws_s2, None).await });
    for _ in 0..64 {
        if Arc::strong_count(&lock_ref) >= 3 {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(
        Arc::strong_count(&lock_ref) >= 3,
        "second caller must acquire and wait on the same per-workspace lock"
    );
    drop(lock_ref);
    release_tx.send_modify(|n| *n += 1);
    task_s1
        .await
        .expect("join ws-same 1")
        .expect("ws-same 1 ok");
    task_s2
        .await
        .expect("join ws-same 2")
        .expect("ws-same 2 ok");

    assert_eq!(
        e2ee.resolve_calls
            .lock()
            .iter()
            .filter(|w| **w == ws_same)
            .count(),
        1,
        "concurrent callers for the same workspace must resolve mode once"
    );
    assert_eq!(
        remotes.lock().iter().filter(|r| **r == ws_same.0).count(),
        1,
        "concurrent callers for the same workspace must configure remote once"
    );

    // Dead weak entries are pruned on subsequent lock acquisition.
    drop(runtime.workspace_connect_lock(&ws_same));
    assert_eq!(
        runtime.connecting.lock().len(),
        1,
        "pruning must remove dead entries from completed connects"
    );

    drop(runtime.stop().await);
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}

#[tokio::test]
async fn configure_workspace_remote_prefers_minted_sync_url_over_profile_fallback() {
    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let dir = std::env::temp_dir().join(format!(
        "lody-rt-minted-sync-url-{}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let (client_io, mut server_io) = duplex(256 * 1024);
    type ConfiguredRemoteEntry = (String, String, Option<Vec<String>>);
    let configured_urls: Arc<Mutex<Vec<ConfiguredRemoteEntry>>> = Arc::new(Mutex::new(Vec::new()));
    let urls_srv = Arc::clone(&configured_urls);

    let srv = tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        while server_io.read_exact(&mut len_buf).await.is_ok() {
            let mut body = vec![0u8; u32::from_be_bytes(len_buf) as usize];
            if server_io.read_exact(&mut body).await.is_err() {
                break;
            }
            let env = decode_json_body::<ClientEnvelope>(&body).expect("decode ClientEnvelope");
            if let ClientRequest::ConfigureRemote {
                namespace, remote, ..
            } = &env.request
            {
                urls_srv.lock().push((
                    namespace.clone(),
                    remote.base_url.clone(),
                    remote.shard_urls.as_ref().map(|s| s.large_post.clone()),
                ));
            }
            let frame = encode_length_prefixed(&ServerMessage::Ok {
                req_id: env.req_id,
                data: RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            })
            .expect("encode ServerMessage");
            if server_io.write_all(&frame).await.is_err() {
                break;
            }
        }
    });

    struct AlwaysPlaintextE2ee;

    #[async_trait]
    impl ClientE2eeEngine for AlwaysPlaintextE2ee {
        fn pinned_mode(&self, _workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            Some(WorkspaceSecurityMode::Plaintext)
        }
        fn verify_and_pin_mode(
            &self,
            _workspace_id: &WorkspaceId,
            _next_mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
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
    }

    type MintedGrantSpec = (String, Option<String>, Vec<String>);
    struct MintedUrlBackend {
        profile: ServerProfile,
        minted_by_ws: Mutex<BTreeMap<WorkspaceId, MintedGrantSpec>>,
        observed_grants: Mutex<Vec<(String, String, Vec<String>)>>,
        released_owners: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl AuthAndAccessPort for MintedUrlBackend {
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
            _w: &WorkspaceId,
            _m: &lody_ports::MachineId,
        ) -> PortResult<()> {
            Ok(())
        }
        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("u-test".to_string())))
        }
    }

    #[async_trait]
    impl StreamsTokenPort for MintedUrlBackend {
        async fn mint_streams_sync_token(
            &self,
            workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            let (sync_url, shard_host_suffix, route_candidates) = self
                .minted_by_ws
                .lock()
                .get(workspace_id)
                .cloned()
                .unwrap_or_default();
            Ok(StreamsSyncToken {
                token: "streams-tok-1".to_string(),
                sync_url,
                shard_host_suffix,
                route_candidates,
                expires_at_epoch_ms: 1_760_003_600_000,
            })
        }
        async fn mint_streams_sync_token_with_host_auth(
            &self,
            workspace_id: &WorkspaceId,
            _host_auth_token: &str,
        ) -> PortResult<StreamsSyncToken> {
            self.mint_streams_sync_token(workspace_id).await
        }
    }

    impl LodyControlBackend for MintedUrlBackend {
        fn profile(&self) -> &ServerProfile {
            &self.profile
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
        fn observe_streams_grant(&self, owner_id: &str, grant: &StreamsSyncToken) {
            self.observed_grants.lock().push((
                owner_id.to_string(),
                grant.sync_url.clone(),
                grant.route_candidates.clone(),
            ));
        }
        fn release_streams_grant(&self, owner_id: &str) {
            self.released_owners.lock().push(owner_id.to_string());
        }
    }

    let ws_minted = WorkspaceId("ws-minted-gateway".to_string());
    let ws_fallback = WorkspaceId("ws-fallback-gateway".to_string());

    let mut profile = test_profile();
    // Mirrors DesktopHost's synthesized profile when `LODY_LORO_STREAMS_BASE_URL` is unset.
    profile.discovery.streams_sync_url = Some("https://api.lody.ai".to_string());

    let backend = Arc::new(MintedUrlBackend {
        profile: profile.clone(),
        minted_by_ws: Mutex::new(BTreeMap::from([
            (
                ws_minted.clone(),
                (
                    "https://streams.lody.ai".to_string(),
                    Some("streams.example.test".to_string()),
                    vec!["tokyo".to_string(), "gcp".to_string()],
                ),
            ),
            (ws_fallback.clone(), (String::new(), None, Vec::new())),
        ])),
        observed_grants: Mutex::new(Vec::new()),
        released_owners: Mutex::new(Vec::new()),
    });

    let runtime = Arc::new(LodyClientRuntime::new(
        RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        ),
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        Arc::new(TestBridge),
        Arc::new(AlwaysPlaintextE2ee),
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    runtime
        .ensure_workspace_connected(&ws_minted, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("connect minted workspace");
    runtime
        .ensure_workspace_connected(&ws_fallback, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("connect fallback workspace");

    let recorded = configured_urls.lock().clone();
    assert_eq!(
        recorded,
        vec![
            (
                ws_minted.0.clone(),
                "https://streams.lody.ai".to_string(),
                Some(vec![
                    "https://write-a.streams.example.test".to_string(),
                    "https://write-b.streams.example.test".to_string(),
                    "https://write-c.streams.example.test".to_string(),
                    "https://write-d.streams.example.test".to_string(),
                ]),
            ),
            (
                ws_fallback.0.clone(),
                "https://api.lody.ai".to_string(),
                None
            ),
        ],
        "minted gatewayBaseUrl and shardHostSuffix must override the fallback profile streams_sync_url"
    );
    assert_eq!(
        backend.observed_grants.lock().clone(),
        vec![
            (
                format!("ws:{}", ws_minted.0),
                "https://streams.lody.ai".to_string(),
                vec!["tokyo".to_string(), "gcp".to_string()],
            ),
            (format!("ws:{}", ws_fallback.0), String::new(), Vec::new(),),
        ],
        "connecting a workspace must report its Streams grant to the control backend"
    );

    drop(runtime.stop().await);
    assert!(
        backend
            .released_owners
            .lock()
            .contains(&format!("ws:{}", ws_minted.0)),
        "stopping the runtime must release workspace Streams grant owners"
    );
    srv.abort();
    drop(std::fs::remove_dir_all(&dir));
}
