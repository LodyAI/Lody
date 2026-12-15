use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use lody_client::{
    ClientCommand, ClientEventKind, ClientHostBridge, ClientStartConfig, LodyClientPort,
    LodyClientRuntime, RemoteFeatureRpcReply, RemoteMachineRpcPort, RuntimeEventEnvelope,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_engine::LoroEngineHub;
use lody_mobile_projection::{
    BillingEntitlement, CheckTurnQuotaResult, ControlTurnResult, CreateSessionRejectReason,
    CreateSessionResult, EditSessionResult, ForkSessionRejectReason, ForkSessionResult,
    GenerateSessionTitleErrorCode, GenerateSessionTitleResult, ManageMessageQueueResult,
    ManageMessageQueueResultState, QuotaReason, RespondPermissionResult,
    RespondPermissionResultState, RetryPendingInputResult, RetryPendingInputState, SendTurnResult,
    StatusViewCommandResult,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEventKindV2, MobileClientEventV2,
    MobileEventListenerV2, MobileExternalDocUpdate, MobileProductionConfig,
    open_mobile_lody_client_production,
};
use lody_ports::{
    DataPlaneSyncPort, LoroSessionDocMutation, MachineAccessCheck, MachineAccessDecision,
    MachineId, PortError, PortErrorKind, PortResult, StreamsSyncToken, UserId, VirtualClock,
    WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::ClientOptions;
use loro_repo_client::loro_repo_types::{
    ClientRequest, EncryptionPolicy, FlockKey, FlockOp, RoomKey, WirePatch, WireValue,
};
use loro_repo_engine::{ContentProtector, LodyKeyringProtector, OpenDirOptions, RepoEngine};
use serde_json::{Value, json};
use tempfile::tempdir;
use tokio::time::timeout;

fn wire_val(v: Value) -> WireValue {
    serde_json::from_value(v).expect("WireValue from json")
}

fn wire_patch(ops: Value) -> WirePatch {
    serde_json::from_value(ops).expect("WirePatch from json")
}

fn flock_put(parts: &[Value], value: Value) -> FlockOp {
    let key: FlockKey = parts.iter().cloned().map(wire_val).collect();
    FlockOp::Put {
        key,
        value: wire_val(value),
    }
}

fn seed_workspace_and_machine_meta(
    engine: &RepoEngine,
    ws_id: &str,
    machine_id: &str,
    user_id: &str,
    include_collab_cap: bool,
) {
    let meta_room = RoomKey::meta();
    drop(engine.execute(ClientRequest::CreateRoom {
        namespace: ws_id.to_string(),
        room: meta_room.clone(),
        encryption: EncryptionPolicy::Plaintext,
        root_containers: BTreeMap::new(),
        doc_schema: None,
    }));
    engine
        .execute(ClientRequest::FlockBatch {
            namespace: ws_id.to_string(),
            room: meta_room,
            ops: vec![
                flock_put(&[json!("workspace"), json!("name")], json!("S3/S4 E2E WS")),
                flock_put(
                    &[json!("machine"), json!(machine_id), json!("name")],
                    json!("Daemon Mac"),
                ),
            ],
            writer: None,
            precondition: None,
        })
        .expect("seed workspace meta");

    engine
        .execute(ClientRequest::EphemeralSet {
            namespace: ws_id.to_string(),
            room: RoomKey::meta(),
            channel: "presence".to_string(),
            key: format!("machine:{machine_id}:inst-1"),
            value: Some(wire_val(json!({
                "kind": "machine",
                "machineId": machine_id,
                "instanceId": "inst-1",
                "updatedAt": 1_765_800_000_000_f64,
            }))),
            connection_bound: false,
            ttl_ms: 90_000,
        })
        .expect("seed machine presence");

    let mf_room = RoomKey::flock(format!("{ws_id}:mf:{machine_id}"));
    drop(engine.execute(ClientRequest::CreateRoom {
        namespace: ws_id.to_string(),
        room: mf_room.clone(),
        encryption: EncryptionPolicy::Plaintext,
        root_containers: BTreeMap::new(),
        doc_schema: None,
    }));

    let caps = json!({
        "sessionFork": true,
        "sessionForkWorktree": true,
        "sessionTitleRegeneration": 1,
        "sessionCollaborationControl": if include_collab_cap { 1 } else { 0 },
    });
    let doc_id = format!("machine-{machine_id}");
    engine
        .execute(ClientRequest::FlockBatch {
            namespace: ws_id.to_string(),
            room: mf_room,
            ops: vec![
                flock_put(&[json!("e"), json!(doc_id)], json!(true)),
                flock_put(
                    &[json!("agentConfig"), json!("cfg-scripted")],
                    json!({
                        "id": "cfg-scripted", "machineId": machine_id, "name": "Scripted",
                        "cliType": "custom", "agentType": "scripted-acp"
                    }),
                ),
                flock_put(
                    &[json!("m"), json!(doc_id), json!("agentConfigs")],
                    json!([
                        {
                            "id": "cfg-codex",
                            "cliType": "builtin",
                            "agentType": "codex",
                            "label": "Codex",
                        }
                    ]),
                ),
                flock_put(
                    &[json!("m"), json!(doc_id), json!("protocolCapabilities")],
                    caps,
                ),
                flock_put(
                    &[json!("m"), json!(doc_id), json!("ownerUserId")],
                    json!(user_id),
                ),
                flock_put(
                    &[json!("acpCapability"), json!("cfg-codex")],
                    json!({
                        "provenance": "runtime",
                        "sessionFork": true,
                        "sessionForkWorktree": true,
                        "sessionTitle": true,
                        "acknowledgedSteer": true,
                    }),
                ),
            ],
            writer: None,
            precondition: None,
        })
        .expect("seed machine flock");
}

#[derive(Default)]
struct RecordingRemoteRpc {
    calls: Mutex<Vec<(String, String, Value)>>,
}

impl RecordingRemoteRpc {
    fn recorded(&self) -> Vec<(String, String, Value)> {
        self.calls.lock().expect("rpc calls lock").clone()
    }
}

#[async_trait]
impl RemoteMachineRpcPort for RecordingRemoteRpc {
    async fn send_feature_rpc(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.calls.lock().expect("rpc calls lock").push((
            machine_id.0.clone(),
            method.to_string(),
            params.clone(),
        ));

        let result = match method {
            "session/dispatch-turn" | "session/steer" | "session/cancel" => {
                json!({ "accepted": true })
            }
            "session/edit-and-resend" => {
                json!({
                    "type": "session/edit-and-resend_response",
                    "sessionId": params["sessionId"],
                    "replacementUserTurnId": params["replacementUserTurnId"],
                    "success": true,
                })
            }
            "session/fork" => {
                json!({
                    "success": true,
                    "sourceSessionId": params["sourceSessionId"],
                    "targetSessionId": params["targetSessionId"],
                    "sessionId": params["targetSessionId"],
                })
            }
            "session/generate-title" => {
                json!({
                    "type": "session/generate-title_response",
                    "sessionId": params["sessionId"],
                    "success": true,
                    "title": "Generated Concise Title\nWith Cleanup",
                })
            }
            "local-project/git-state" => json!({
                "success": true,
                "state": { "git": true },
                "localProjectId": params["localProjectId"],
                "machineId": machine_id.0,
                "workspaceId": workspace_id.0,
            }),
            other => {
                return Err(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    format!("unexpected mock rpc {other}"),
                ));
            }
        };

        Ok(RemoteFeatureRpcReply {
            responder_device_id: machine_id.0.clone(),
            result,
        })
    }
}

struct MockHostBridge {
    rpc: RecordingRemoteRpc,
}

#[async_trait]
impl ClientHostBridge for MockHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }

    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(&self.rpc)
    }
}

struct StubAuthAccess {
    user_id: String,
}

#[async_trait]
impl AuthAndAccessPort for StubAuthAccess {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId(self.user_id.clone())))
    }
}

struct StubStreamsTokens;
#[async_trait]
impl StreamsTokenPort for StubStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "offline test",
        ))
    }
}

struct StubControlBackend {
    profile: ServerProfile,
    auth: StubAuthAccess,
    streams: StubStreamsTokens,
}

impl StubControlBackend {
    fn new_local(user_id: &str) -> Self {
        Self {
            profile: ServerProfile {
                server_id: ServerId::official_cloud(),
                server_origin: "https://api.lody.ai".to_string(),
                discovery: WellKnownDiscoveryDoc {
                    schema_version: 1,
                    instance_id: "inst-s3-s4".to_string(),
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
            },
            auth: StubAuthAccess {
                user_id: user_id.to_string(),
            },
            streams: StubStreamsTokens,
        }
    }
}

impl LodyControlBackend for StubControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        &self.streams
    }
}

#[tokio::test]
async fn s3_s4_full_roundtrip_on_real_disk_repo_engine_is_daemon_compatible() {
    let dir = tempdir().expect("tempdir");
    let ws_str = "ws-s3s4-real";
    let ws = WorkspaceId(ws_str.to_string());
    let machine_id = "m1";
    let user_id = "user-s3s4";

    let hub = LoroEngineHub::open_dir(dir.path(), MachineId(machine_id.to_string()))
        .expect("open LoroEngineHub on disk");
    seed_workspace_and_machine_meta(hub.engine(), ws_str, machine_id, user_id, true);

    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let clock = Arc::new(VirtualClock::new(1_765_800_000_000));
    let host_bridge = Arc::new(MockHostBridge {
        rpc: RecordingRemoteRpc::default(),
    });
    let control = Arc::new(StubControlBackend::new_local(user_id));

    let runtime = Arc::new(LodyClientRuntime::with_plaintext_stub(
        repo_client,
        control,
        host_bridge.clone(),
        clock.clone(),
    ));

    let mut event_rx = runtime.subscribe_events().await.expect("subscribe events");
    runtime
        .start(ClientStartConfig {
            server_profile: StubControlBackend::new_local(user_id).profile,
            base_data_dir: dir.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    runtime
        .execute(ClientCommand::Workspace {
            action: "attach".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "securityMode": WorkspaceSecurityMode::Plaintext }),
        })
        .await
        .expect("attach plaintext workspace");

    let hello: Value = runtime
        .runtime_call(
            Some(&ws),
            "hello",
            json!({ "protocol": 1, "generation": 1 }),
        )
        .await
        .expect("hello");

    let methods = hello["supportedMethods"]
        .as_array()
        .expect("supportedMethods array");
    for required in [
        "sendTurn",
        "checkTurnQuota",
        "manageMessageQueue",
        "retryPendingInput",
        "forgetPendingInput",
        "createSession",
        "createTab",
        "controlTurn",
        "respondPermission",
        "setCollaborationStopped",
        "forkSession",
        "editSession",
        "generateSessionTitle",
        "setParentConversation",
        "setSessionOwner",
        "setTabClosed",
    ] {
        assert!(
            methods.iter().any(|m| m.as_str() == Some(required)),
            "capabilities missing {required}"
        );
    }

    // -----------------------------------------------------------------------
    // 1. createSession with initial prompt + RunConfig + quote -> verified by LoroEngineHub
    // -----------------------------------------------------------------------
    let sid_root = "11111111-1111-4111-8111-111111111111";
    let init_turn_id = "turn-init-1";
    let create_val = runtime
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "workspaceId": ws_str,
                "sessionId": sid_root,
                "machineId": machine_id,
                "agentConfigId": "cfg-codex",
                "projectId": "github:LodyAI/Lody",
                "branch": "main",
                "title": "Root E2E Session",
                "prompt": "Inspect Cargo workspace",
                "turnId": init_turn_id,
                "modelId": { "value": "gpt-5" },
                "modeId": "code",
                "reasoningEffort": { "value": "high" },
                "fastMode": true,
                "quotes": [{ "id": "q0", "text": "quoted snippet", "comment": "key check" }],
                "billingEntitlement": { "effectivePlanTier": "free", "checkoutPending": false },
            }),
        )
        .await
        .expect("createSession");
    let create_res: CreateSessionResult =
        serde_json::from_value(create_val).expect("decode CreateSessionResult");
    match &create_res {
        CreateSessionResult::Created { session } => {
            assert_eq!(session.id, sid_root);
            assert_eq!(session.machine_id, machine_id);
            assert_eq!(session.title, "Root E2E Session");
            assert_eq!(session.cli_type.as_deref(), Some("builtin"));
            assert_eq!(session.agent_type.as_deref(), Some("codex"));
        }
        other => panic!("expected Created, got {other:?}"),
    }

    // Real Rust daemon `LoroEngineHub::list_machine_sessions_needing_dispatch` & `has_ready_loro_mq_entry`!
    let needing_dispatch = hub
        .list_machine_sessions_needing_dispatch(&ws, machine_id)
        .expect("daemon list_machine_sessions_needing_dispatch");
    assert!(
        needing_dispatch.iter().any(|s| s.session_id == sid_root),
        "daemon must discover newly created session with initial turn: {needing_dispatch:?}"
    );
    assert!(
        hub.has_ready_loro_mq_entry(&ws, sid_root)
            .expect("has_ready_loro_mq_entry"),
        "daemon must see mq[0] ready on session-{sid_root}"
    );

    // Promote initial mq[0] via real daemon `PromoteFirstQueuedMessage` -> `read_pending_loro_session_turns`!
    let promoted = hub
        .mutate_loro_session_doc(
            &ws,
            sid_root,
            false,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: init_turn_id.to_string(),
                timestamp: "2026-12-15T10:00:00Z".to_string(),
                now_ms: Some(1_765_800_000_000),
            },
        )
        .expect("daemon PromoteFirstQueuedMessage");
    assert_eq!(promoted.as_deref(), Some(init_turn_id));

    let pending_turns = hub
        .read_pending_loro_session_turns(&ws, sid_root)
        .expect("daemon read_pending_loro_session_turns");
    assert_eq!(pending_turns.len(), 1, "expected 1 promoted initial turn");
    assert_eq!(pending_turns[0].turn_id, init_turn_id);
    assert_eq!(pending_turns[0].model_id.as_deref(), Some("gpt-5"));
    assert_eq!(pending_turns[0].mode_id.as_deref(), Some("code"));
    assert_eq!(
        pending_turns[0]
            .config_option_values
            .get("reasoning_effort"),
        Some(&json!("high"))
    );
    assert_eq!(
        pending_turns[0].config_option_values.get("fast-mode"),
        Some(&json!(true))
    );
    assert!(
        pending_turns[0].prompt.contains("Inspect Cargo workspace")
            && pending_turns[0].prompt.contains("quoted snippet")
    );

    // Verify catalogDelta + synced + session events fired.
    let mut saw_catalog_delta = false;
    let mut saw_synced = false;
    let mut saw_session_event = false;
    for _ in 0..32 {
        match timeout(Duration::from_millis(120), event_rx.recv()).await {
            Ok(Ok(ev)) => {
                if let ClientEventKind::Runtime { ref event_json } = ev.kind
                    && let Ok(env) = serde_json::from_str::<RuntimeEventEnvelope>(event_json)
                {
                    match env.method.as_str() {
                        "catalogDelta" => saw_catalog_delta = true,
                        "synced" => saw_synced = true,
                        "session" => saw_session_event = true,
                        _ => {}
                    }
                }
            }
            _ => break,
        }
    }
    assert!(
        saw_catalog_delta,
        "expected catalogDelta event after createSession"
    );
    assert!(saw_synced, "expected synced event after createSession");
    assert!(
        saw_session_event,
        "expected session event after createSession"
    );

    // -----------------------------------------------------------------------
    // 2. createTab inheriting parent session context
    // -----------------------------------------------------------------------
    let sid_tab = "22222222-2222-4222-8222-222222222222";
    let tab_res: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "createTab",
                json!({
                    "workspaceId": ws_str,
                    "sessionId": sid_tab,
                    "parentSessionId": sid_root,
                    "title": "Child Investigation Tab",
                    "billingEntitlement": null,
                }),
            )
            .await
            .expect("createTab"),
    )
    .expect("decode createTab");
    match tab_res {
        CreateSessionResult::Created { session } => {
            assert_eq!(session.id, sid_tab);
            assert_eq!(session.parent_session_id.as_deref(), Some(sid_root));
            assert_eq!(session.machine_id, machine_id);
        }
        other => panic!("expected Created tab, got {other:?}"),
    }

    // -----------------------------------------------------------------------
    // 3. sendTurn normal + queued + manageMessageQueue (lock/save/reorder/send/remove)
    // -----------------------------------------------------------------------
    let q1_res: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws_str,
                    "sessionId": sid_root,
                    "id": "turn-q1",
                    "queue": true,
                    "machineId": machine_id,
                    "text": "Queued task alpha",
                    "images": [{
                        "fileName": "shot.png",
                        "mimeType": "image/png",
                        "imageId": "img-1",
                        "sizeBytes": 1024,
                        "storageSessionId": sid_root,
                    }],
                    "billingEntitlement": null,
                }),
            )
            .await
            .expect("sendTurn q1"),
    )
    .expect("decode SendTurnResult q1");
    assert_eq!(
        q1_res,
        SendTurnResult::Queued {
            id: "turn-q1".to_string()
        }
    );

    let q2_res: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws_str,
                    "sessionId": sid_root,
                    "id": "turn-q2",
                    "queue": true,
                    "machineId": machine_id,
                    "text": "Queued task beta",
                    "billingEntitlement": null,
                }),
            )
            .await
            .expect("sendTurn q2"),
    )
    .expect("decode SendTurnResult q2");
    assert_eq!(
        q2_res,
        SendTurnResult::Queued {
            id: "turn-q2".to_string()
        }
    );

    let lock_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "action": "lock", "sessionId": sid_root, "itemId": "turn-q1" }),
            )
            .await
            .expect("mq lock"),
    )
    .expect("decode lock");
    assert_eq!(lock_res.state, ManageMessageQueueResultState::Ok);

    let save_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "action": "save",
                    "sessionId": sid_root,
                    "itemId": "turn-q1",
                    "userId": user_id,
                    "text": "Edited alpha task",
                    "modeId": "plan",
                }),
            )
            .await
            .expect("mq save"),
    )
    .expect("decode save");
    assert_eq!(save_res.state, ManageMessageQueueResultState::Ok);

    let reorder_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "action": "reorder",
                    "sessionId": sid_root,
                    "orderedIds": ["turn-q2", "turn-q1"],
                }),
            )
            .await
            .expect("mq reorder"),
    )
    .expect("decode reorder");
    assert_eq!(reorder_res.state, ManageMessageQueueResultState::Ok);

    let send_mq_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({
                    "action": "send",
                    "sessionId": sid_root,
                    "machineId": machine_id,
                    "itemId": "turn-q2",
                    "userId": user_id,
                }),
            )
            .await
            .expect("mq send"),
    )
    .expect("decode mq send");
    assert_eq!(send_mq_res.state, ManageMessageQueueResultState::Ok);

    let remove_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "action": "remove", "sessionId": sid_root, "itemId": "turn-q1" }),
            )
            .await
            .expect("mq remove"),
    )
    .expect("decode mq remove");
    assert_eq!(remove_res.state, ManageMessageQueueResultState::Ok);

    let gone_res: ManageMessageQueueResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({ "action": "remove", "sessionId": sid_root, "itemId": "nonexistent" }),
            )
            .await
            .expect("mq gone"),
    )
    .expect("decode mq gone");
    assert_eq!(gone_res.state, ManageMessageQueueResultState::Gone);

    // -----------------------------------------------------------------------
    // 4. checkTurnQuota (checkoutPending rejection vs allowed)
    // -----------------------------------------------------------------------
    let quota_ok: CheckTurnQuotaResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({
                    "sessionId": sid_root,
                    "billingEntitlement": BillingEntitlement {
                        effective_plan_tier: "free".to_string(),
                        checkout_pending: false,
                    }
                }),
            )
            .await
            .expect("checkTurnQuota ok"),
    )
    .expect("decode checkTurnQuota");
    assert_eq!(quota_ok, CheckTurnQuotaResult::Allowed);

    let quota_blocked: CheckTurnQuotaResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({
                    "sessionId": sid_root,
                    "billingEntitlement": { "effectivePlanTier": "free", "checkoutPending": true }
                }),
            )
            .await
            .expect("checkTurnQuota blocked"),
    )
    .expect("decode checkTurnQuota blocked");
    assert_eq!(
        quota_blocked,
        CheckTurnQuotaResult::NotSent {
            reason: QuotaReason::WorkspacePaymentRequired
        }
    );

    // -----------------------------------------------------------------------
    // 5. retryPendingInput + forgetPendingInput
    // -----------------------------------------------------------------------
    let retry_missing: RetryPendingInputResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid_root, "inputId": "turn-never-saved" }),
            )
            .await
            .expect("retry missing"),
    )
    .expect("decode retry missing");
    assert_eq!(retry_missing.state, RetryPendingInputState::NotSaved);

    let retry_queued: RetryPendingInputResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({ "sessionId": sid_root, "inputId": "turn-q2" }),
            )
            .await
            .expect("retry queued"),
    )
    .expect("decode retry queued");
    assert_eq!(retry_queued.state, RetryPendingInputState::Queued);

    let forget_val = runtime
        .runtime_call(
            Some(&ws),
            "forgetPendingInput",
            json!({ "sessionId": sid_root, "inputId": "turn-q2" }),
        )
        .await
        .expect("forgetPendingInput");
    assert_eq!(forget_val, json!({}));

    // First test editSession on `user-edit-target` (right after finished `asst-done`),
    // before appending `asst-live` + `turn-steer-1`.
    hub.engine()
        .execute(ClientRequest::DocApplyPatch {
            namespace: ws_str.to_string(),
            room: RoomKey::doc(format!("session-{sid_root}")),
            patch: wire_patch(json!([
                {
                    "op": "arr_splice",
                    "path": ["history"],
                    "at": 1,
                    "del": 0,
                    "items": [
                        {
                            "id": "asst-done",
                            "role": "assistant",
                            "userTurnId": init_turn_id,
                            "acpTurnId": "acp-done-1",
                            "finished": true,
                            "endedAt": 1_765_800_005_000i64,
                            "items": [{ "type": "text", "text": "Finished step 1" }],
                        },
                        {
                            "id": "user-edit-target",
                            "role": "user",
                            "status": "complete",
                            "finished": true,
                            "timestamp": "2026-12-15T10:01:00Z",
                            "userId": user_id,
                            "items": [{ "type": "text", "text": "Second user command" }],
                            "inputConfig": { "prompt": "Second user command" },
                        }
                    ]
                }
            ])),
            writer: None,
            precondition: None,
            root_containers: BTreeMap::new(),
            doc_schema: None,
        })
        .expect("seed editable history");

    let edit_read: EditSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "action": "read",
                    "sessionId": sid_root,
                    "expectedUserTurnId": "user-edit-target",
                    "userId": user_id,
                    "billingEntitlement": null,
                }),
            )
            .await
            .expect("editSession read"),
    )
    .expect("decode editSession read");
    match edit_read {
        EditSessionResult::Ready { id, text, .. } => {
            assert_eq!(id, "user-edit-target");
            assert_eq!(text, "Second user command");
        }
        other => panic!("expected EditSessionResult::Ready, got {other:?}"),
    }

    let edit_send: EditSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "action": "send",
                    "sessionId": sid_root,
                    "expectedUserTurnId": "user-edit-target",
                    "id": "turn-edited-2",
                    "userId": user_id,
                    "text": "Revised command text",
                    "billingEntitlement": null,
                }),
            )
            .await
            .expect("editSession send"),
    )
    .expect("decode editSession send");
    assert_eq!(
        edit_send,
        EditSessionResult::Accepted {
            id: "turn-edited-2".to_string()
        }
    );

    // Seed active assistant turn with pending permission
    hub.engine()
        .execute(ClientRequest::DocApplyPatch {
            namespace: ws_str.to_string(),
            room: RoomKey::doc(format!("session-{sid_root}")),
            patch: wire_patch(json!([
                {
                    "op": "arr_splice",
                    "path": ["history"],
                    "at": 3,
                    "del": 0,
                    "items": [
                        {
                            "id": "asst-live",
                            "role": "assistant",
                            "userTurnId": "user-edit-target",
                            "finished": false,
                            "status": "streaming",
                            "items": [
                                {
                                    "type": "tool_call",
                                    "toolCallId": "tc-perm",
                                    "kind": "execute",
                                    "title": "Run cargo test?",
                                    "status": "waiting_permission",
                                    "permissionRequest": {
                                        "requestId": "perm-req-1",
                                        "kind": "permission",
                                        "title": "Run cargo test?",
                                        "options": [
                                            { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                                            { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                                        ],
                                        "outcome": null
                                    }
                                }
                            ]
                        }
                    ]
                }
            ])),
            writer: None,
            precondition: None,
            root_containers: BTreeMap::new(),
            doc_schema: None,
        })
        .expect("seed active assistant + permission history");

    // In-flight steer `sendTurn(guide: true)` -> appends `pending_apply` + Meta `steerTurnStatuses`
    let steer_res: SendTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws_str,
                    "sessionId": sid_root,
                    "id": "turn-steer-1",
                    "guide": true,
                    "machineId": machine_id,
                    "text": "Focus only on failing unit tests",
                    "billingEntitlement": null,
                }),
            )
            .await
            .expect("steer sendTurn"),
    )
    .expect("decode steer SendTurnResult");
    assert_eq!(
        steer_res,
        SendTurnResult::Uploaded {
            id: "turn-steer-1".to_string(),
            reason: None,
            awaiting_guide: Some(true),
        }
    );
    let meta_map_after_steer = hub
        .read_session_meta_fields_map(&ws, sid_root)
        .expect("read meta")
        .expect("session meta exists");
    assert_eq!(
        meta_map_after_steer
            .get("steerTurnStatuses")
            .and_then(|m| m.get("turn-steer-1")),
        Some(&json!("pending"))
    );

    // `respondPermission` -> Accepted -> verified readable by LoroEngineHub + idempotency + Conflict + Stale
    let wrong_item: RespondPermissionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({
                    "sessionId": sid_root, "entryId": "asst-live", "itemId": "unrelated",
                    "requestId": "perm-req-1", "optionId": "allow_once",
                }),
            )
            .await
            .expect("respondPermission different tool"),
    )
    .expect("decode stale");
    assert_eq!(wrong_item.state, RespondPermissionResultState::Stale);
    let perm_ok: RespondPermissionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({
                    "sessionId": sid_root,
                    "entryId": "asst-live",
                    "itemId": "tc-perm",
                    "requestId": "perm-req-1",
                    "optionId": "allow_once",
                }),
            )
            .await
            .expect("respondPermission"),
    )
    .expect("decode RespondPermissionResult");
    assert_eq!(perm_ok.state, RespondPermissionResultState::Accepted);

    let daemon_history = hub
        .read_loro_session_history_entries(&ws, sid_root)
        .expect("daemon read_loro_session_history_entries");
    let perm_item = daemon_history
        .iter()
        .find(|e| e.get("id").and_then(Value::as_str) == Some("asst-live"))
        .and_then(|e| e.get("items").and_then(Value::as_array))
        .and_then(|items| items.first())
        .and_then(|it| it.get("permissionRequest"))
        .expect("permissionRequest in daemon history");
    assert_eq!(
        perm_item["outcome"],
        json!({ "outcome": "selected", "optionId": "allow_once" })
    );

    let perm_conflict: RespondPermissionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({
                    "sessionId": sid_root,
                    "entryId": "asst-live",
                    "itemId": "tc-perm",
                    "requestId": "perm-req-1",
                    "optionId": "reject_once",
                }),
            )
            .await
            .expect("respondPermission conflict"),
    )
    .expect("decode conflict");
    assert_eq!(perm_conflict.state, RespondPermissionResultState::Conflict);

    let perm_stale: RespondPermissionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({
                    "sessionId": sid_root,
                    "entryId": "asst-live",
                    "itemId": "tc-perm",
                    "requestId": "perm-missing",
                    "optionId": "allow_once",
                }),
            )
            .await
            .expect("respondPermission stale"),
    )
    .expect("decode stale");
    assert_eq!(perm_stale.state, RespondPermissionResultState::Stale);

    // `controlTurn` (stop) -> writes `cancelRequest.{id, pauseInbox, turnId}` & Meta `lastCanceledTurn`
    let stop_res: ControlTurnResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({
                    "action": "stop",
                    "sessionId": sid_root,
                    "machineId": machine_id,
                    "turnId": "asst-live",
                    "requestId": "cancel-e2e-1",
                }),
            )
            .await
            .expect("controlTurn stop"),
    )
    .expect("decode ControlTurnResult");
    assert_eq!(stop_res, ControlTurnResult::Stopped);

    let ctrl_snap = hub
        .read_loro_session_control(&ws, sid_root)
        .expect("daemon read_loro_session_control");
    assert_eq!(ctrl_snap.cancel_request_id.as_deref(), Some("cancel-e2e-1"));
    assert_eq!(ctrl_snap.cancel_pause_inbox, Some(true));
    assert_eq!(ctrl_snap.cancel_turn_id.as_deref(), Some("asst-live"));
    let meta_after_cancel = hub
        .read_session_meta_fields_map(&ws, sid_root)
        .expect("read meta")
        .expect("session meta exists");
    assert_eq!(
        meta_after_cancel.get("lastCanceledTurn"),
        Some(&json!("cancel-request:cancel-e2e-1"))
    );

    // -----------------------------------------------------------------------
    // 7. forkSession (read + send), editSession (read + send), generateSessionTitle,
    //    setCollaborationStopped, setParentConversation, setSessionOwner, setTabClosed, S5 fail-closed
    // -----------------------------------------------------------------------
    let fork_read: ForkSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "sourceSessionId": sid_root,
                    "sourceTurnId": "asst-done",
                    "action": "read",
                }),
            )
            .await
            .expect("forkSession read"),
    )
    .expect("decode forkSession read");
    assert_eq!(
        fork_read,
        ForkSessionResult::Ready {
            worktree_available: Some(true)
        }
    );

    let fork_send: ForkSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "sourceSessionId": sid_root,
                    "sourceTurnId": "asst-done",
                    "action": "send",
                    "targetSessionId": "33333333-3333-4333-8333-333333333333",
                    "destination": "new_worktree",
                }),
            )
            .await
            .expect("forkSession send"),
    )
    .expect("decode forkSession send");
    assert_eq!(fork_send, ForkSessionResult::Created);

    let title_ready: GenerateSessionTitleResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "generateSessionTitle",
                json!({
                    "action": "generate",
                    "sessionId": sid_root,
                    "requestId": "title-req-1",
                }),
            )
            .await
            .expect("generateSessionTitle"),
    )
    .expect("decode generateSessionTitle");
    assert_eq!(
        title_ready,
        GenerateSessionTitleResult::Ready {
            title: "Generated Concise Title With Cleanup".to_string(),
        }
    );
    let title_cancel: GenerateSessionTitleResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "generateSessionTitle",
                json!({
                    "action": "cancel",
                    "sessionId": sid_root,
                    "requestId": "title-req-1",
                }),
            )
            .await
            .expect("generateSessionTitle cancel"),
    )
    .expect("decode generateSessionTitle cancel");
    assert_eq!(
        title_cancel,
        GenerateSessionTitleResult::Failed {
            code: GenerateSessionTitleErrorCode::Cancelled,
            message: None,
        }
    );

    // `setCollaborationStopped` atomically updates root + child tab
    assert_eq!(
        runtime
            .runtime_call(
                Some(&ws),
                "setCollaborationStopped",
                json!({ "sessionId": sid_root, "stopped": true }),
            )
            .await
            .expect("setCollaborationStopped"),
        json!({})
    );
    assert_eq!(
        hub.read_session_meta_fields_map(&ws, sid_root)
            .expect("read root meta")
            .and_then(|m| m.get("collaborationStopped").cloned()),
        Some(json!(true))
    );
    assert_eq!(
        hub.read_session_meta_fields_map(&ws, sid_tab)
            .expect("read tab meta")
            .and_then(|m| m.get("collaborationStopped").cloned()),
        Some(json!(true))
    );

    // `setParentConversation` (root-to-root + cycle guard)
    let sid_parent = "44444444-4444-4444-8444-444444444444";
    runtime
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "workspaceId": ws_str,
                "sessionId": sid_parent,
                "machineId": machine_id,
                "agentConfigId": "cfg-codex",
                "title": "Parent Conversation",
                "projectId": format!("{machine_id}:local:sample-repo"),
                "branch": "unused-shared-branch",
                "billingEntitlement": null,
            }),
        )
        .await
        .expect("createSession parent");
    assert_eq!(
        hub.read_session_meta_fields_map(&ws, sid_parent)
            .expect("read local session meta")
            .and_then(|m| m.get("project").cloned()),
        Some(json!({"kind": "local", "localProjectId": "sample-repo"}))
    );

    let parent_res: StatusViewCommandResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "setParentConversation",
                json!({ "sessionId": sid_root, "parentConversationId": sid_parent }),
            )
            .await
            .expect("setParentConversation"),
    )
    .expect("decode setParentConversation");
    assert_eq!(parent_res.writes, 1);

    let cycle_err = runtime
        .runtime_call(
            Some(&ws),
            "setParentConversation",
            json!({ "sessionId": sid_parent, "parentConversationId": sid_root }),
        )
        .await
        .expect_err("cycle must fail closed");
    assert_eq!(cycle_err.kind, PortErrorKind::Conflict);

    // `setSessionOwner` & `setTabClosed`
    assert_eq!(
        runtime
            .runtime_call(
                Some(&ws),
                "setSessionOwner",
                json!({ "sessionId": sid_root, "userId": "user-new-owner" }),
            )
            .await
            .expect("setSessionOwner"),
        json!({})
    );
    assert_eq!(
        hub.read_session_meta_fields_map(&ws, sid_root)
            .expect("read meta owner")
            .and_then(|m| m.get("userId").cloned()),
        Some(json!("user-new-owner"))
    );

    assert_eq!(
        runtime
            .runtime_call(
                Some(&ws),
                "setTabClosed",
                json!({ "sessionId": sid_tab, "closed": true }),
            )
            .await
            .expect("setTabClosed"),
        json!({})
    );
    assert_eq!(
        hub.read_session_meta_fields_map(&ws, sid_tab)
            .expect("read tab closed")
            .and_then(|m| m.get("isTabClosed").cloned()),
        Some(json!(true))
    );

    // Fail-closed when `forkSession` targets nonexistent session
    let missing_fork: ForkSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "sourceSessionId": "99999999-9999-4999-8999-999999999999",
                    "sourceTurnId": "t1",
                    "action": "read",
                }),
            )
            .await
            .expect("fork missing"),
    )
    .expect("decode fork missing");
    assert_eq!(
        missing_fork,
        ForkSessionResult::Rejected {
            reason: Some(ForkSessionRejectReason::NotReady)
        }
    );

    // Quota rejection on `createSession` when `checkoutPending: true`
    let rejected_create: CreateSessionResult = serde_json::from_value(
        runtime
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws_str,
                    "sessionId": "88888888-8888-4888-8888-888888888888",
                    "machineId": machine_id,
                    "agentConfigId": "cfg-codex",
                    "billingEntitlement": { "effectivePlanTier": "free", "checkoutPending": true },
                }),
            )
            .await
            .expect("createSession quota reject"),
    )
    .expect("decode rejected create");
    assert_eq!(
        rejected_create,
        CreateSessionResult::Rejected {
            reason: Some(CreateSessionRejectReason::WorkspacePaymentRequired)
        }
    );

    // Verify unsupported non-mobile host methods remain strictly fail-closed (`unsupported_method`)
    for unsupported in [
        "androidEmulatorControl",
        "iosSimulatorControl",
        "decideProposal",
        "inspectProposal",
    ] {
        let err = runtime
            .runtime_call(Some(&ws), unsupported, json!({}))
            .await
            .expect_err("unsupported host method must fail closed");
        assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);
        assert_eq!(err.message, format!("unsupported_method: {unsupported}"));
    }

    assert!(
        !host_bridge.rpc.recorded().is_empty(),
        "expected feature RPCs recorded by host bridge"
    );
    runtime.stop().await.expect("stop runtime");
}

struct StubAuthBridge;
impl MobileAuthBridge for StubAuthBridge {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(None)
    }
}

#[derive(Default)]
struct CapturingListenerV2 {
    events: Mutex<Vec<MobileClientEventV2>>,
    notify: Condvar,
}

impl CapturingListenerV2 {
    fn wait_for<F>(&self, timeout_dur: Duration, mut pred: F) -> Vec<RuntimeEventEnvelope>
    where
        F: FnMut(&[RuntimeEventEnvelope]) -> bool,
    {
        let mut guard = self.events.lock().expect("events lock");
        loop {
            let envs: Vec<RuntimeEventEnvelope> = guard
                .iter()
                .filter_map(|ev| match &ev.kind {
                    MobileClientEventKindV2::Runtime { event_json } => {
                        serde_json::from_str::<RuntimeEventEnvelope>(event_json).ok()
                    }
                    _ => None,
                })
                .collect();
            if pred(&envs) {
                return envs;
            }
            let (next, res) = self
                .notify
                .wait_timeout(guard, timeout_dur)
                .expect("condvar wait");
            guard = next;
            if res.timed_out() {
                return guard
                    .iter()
                    .filter_map(|ev| match &ev.kind {
                        MobileClientEventKindV2::Runtime { event_json } => {
                            serde_json::from_str::<RuntimeEventEnvelope>(event_json).ok()
                        }
                        _ => None,
                    })
                    .collect();
            }
        }
    }
}

impl MobileEventListenerV2 for CapturingListenerV2 {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        let mut guard = self.events.lock().expect("events lock");
        guard.push(event);
        self.notify.notify_all();
    }

    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

struct ListenerAdapter(Arc<CapturingListenerV2>);
impl MobileEventListenerV2 for ListenerAdapter {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.0.on_client_event_v2(event);
    }

    fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
        self.0.on_external_doc_update(update);
    }
}

#[test]
fn uniffi_production_client_s3_s4_runtime_calls_and_events_end_to_end() {
    let dir = tempdir().expect("tempdir");
    let ws_id = "ws-uniffi-s3s4";
    let machine_id = "m-uniffi";
    let user_id = "user-uniffi";
    let sid = "55555555-5555-4555-8555-555555555555";

    let repo_dir = dir.path().join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with(
        &repo_dir,
        OpenDirOptions {
            lock_directory: true,
            protector: Some(protector),
            default_streams_url: None,
        },
    )
    .expect("open RepoEngine");
    seed_workspace_and_machine_meta(&engine, ws_id, machine_id, user_id, false);
    drop(engine);

    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: dir.path().to_string_lossy().to_string(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-uniffi-s3s4".to_string(),
        control_api_url: "https://api.lody.ai/api".to_string(),
        auth_issuer_url: "https://api.lody.ai".to_string(),
        streams_sync_url: None,
        user_id: Some(user_id.to_string()),
    })
    .expect("open_mobile_lody_client_production");

    let listener = Arc::new(CapturingListenerV2::default());
    client
        .start_v2(
            Box::new(StubAuthBridge),
            None,
            None,
            Box::new(ListenerAdapter(listener.clone())),
        )
        .expect("start_v2");
    client
        .verify_plaintext_workspace(ws_id.to_string())
        .expect("verify plaintext");

    let call = |method: &str, params: Value| -> Value {
        let raw = client
            .runtime_call(method.to_string(), params.to_string())
            .unwrap_or_else(|e| panic!("runtime_call({method}) failed: {e:?}"));
        serde_json::from_str(&raw).expect("parse reply")
    };

    call(
        "hello",
        json!({ "protocol": 1, "generation": 1, "workspaceId": ws_id }),
    );

    let created: CreateSessionResult = serde_json::from_value(call(
        "createSession",
        json!({
            "workspaceId": ws_id,
            "sessionId": sid,
            "machineId": machine_id,
            "agentConfigId": "cfg-scripted",
            "title": "UniFFI Real Disk Session",
            "prompt": "Hello via UniFFI",
            "billingEntitlement": null,
        }),
    ))
    .expect("decode created");
    let CreateSessionResult::Created { session } = created else {
        panic!("creation failed: {created:?}");
    };
    assert_eq!(session.cli_type.as_deref(), Some("custom"));
    assert_eq!(session.agent_type.as_deref(), Some("scripted-acp"));

    let send_q: SendTurnResult = serde_json::from_value(call(
        "sendTurn",
        json!({
            "workspaceId": ws_id,
            "sessionId": sid,
            "id": "turn-uniffi-2",
            "machineId": machine_id,
            "text": "Follow up message",
            "billingEntitlement": null,
        }),
    ))
    .expect("decode sendTurn");
    assert!(matches!(
        send_q,
        SendTurnResult::Queued { .. } | SendTurnResult::Accepted { .. }
    ));

    let stopped: ControlTurnResult = serde_json::from_value(call(
        "controlTurn",
        json!({
            "action": "stop",
            "sessionId": sid,
            "machineId": machine_id,
            "turnId": "turn-uniffi-2",
        }),
    ))
    .expect("decode controlTurn");
    assert_eq!(stopped, ControlTurnResult::Stopped);

    // Machine has `sessionCollaborationControl: 0` -> must fail closed!
    let collab_err = client
        .runtime_call(
            "setCollaborationStopped".to_string(),
            json!({ "sessionId": sid, "stopped": true }).to_string(),
        )
        .expect_err("collaborationStopped without cap must fail closed");
    assert!(matches!(collab_err, MobileClientError::Failed { .. }));

    // Live session + catalogDelta events arrived via UniFFI listener
    let envs = listener.wait_for(Duration::from_secs(3), |evs| {
        evs.iter().any(|e| e.method == "session") && evs.iter().any(|e| e.method == "catalogDelta")
    });
    assert!(envs.iter().any(|e| e.method == "session"));
    assert!(envs.iter().any(|e| e.method == "catalogDelta"));

    // Unsupported host method fail-closed
    let s5_err = client
        .runtime_call("androidEmulatorControl".to_string(), "{}".to_string())
        .expect_err("unsupported host method must fail closed");
    assert!(matches!(
        s5_err,
        MobileClientError::Failed { ref code, .. } if code == "unsupported_method"
    ));

    client.stop().expect("stop client");
}
