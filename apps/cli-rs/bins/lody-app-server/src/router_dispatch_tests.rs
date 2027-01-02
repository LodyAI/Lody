use super::*;
use async_trait::async_trait;
use lody_client::ExternalDocBridgePort;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use tokio::sync::broadcast;

#[test]
fn removed_next_actions_stay_off_control_lane_and_canonical_controls_use_it() {
    use lody_app_protocol::next::{CONTROL_BYTES, Error as NextError};

    let mut params = json!({"command":{
        "domain":"extended","namespace":"desktopWorkspace",
        "schema_version":1,"action":"nextCall",
        "payload":{"workspaceId":"lw_local","data":{}},
    }});
    let control = |params: &Value| is_control_lane_request(METHOD_CLIENT_EXECUTE, params);
    let enabled = cfg!(feature = "desktop-next");
    for removed in [
        "nextStatus",
        "nextBlocks",
        "nextBody",
        "nextManage",
        "nextQueue",
        "nextDrafts",
        "nextAttachments",
        "nextInteraction",
        "nextRewrite",
        "nextDoc",
        "nextSchedule",
        "nextAutomation",
        "nextCatalog",
        "nextBots",
        "nextGoals",
        "nextProposals",
        "nextProjects",
        "nextAgents",
        "nextProvider",
        "nextFiles",
        "nextDiff",
        "nextBranch",
        "nextRepository",
        "nextPreferences",
        "nextSearch",
        "nextInbox",
        "nextWorkflow",
        "nextDiagnostics",
        "nextAssets",
        "nextRelations",
        "nextComposer",
        "nextPending",
        "nextChoices",
        "nextNew",
        "nextTerminal",
        "nextAttach",
        "nextCall",
        "nextReady",
        "nextAck",
        "nextClose",
        "nextStop",
        "nextLookup",
        "nextFakeStop",
    ] {
        params["command"]["action"] = json!(removed);
        assert_eq!(
            DesktopNextAction::classify(removed, 1),
            Err(NextError::Unsupported),
            "{removed} must be rejected"
        );
        assert!(!control(&params), "{removed} must not use control lane");
    }
    params["command"]["action"] = json!("nextCloud");
    assert_eq!(
        DesktopNextAction::classify("nextCloud", 1),
        Ok(Some(DesktopNextAction::Cloud))
    );
    assert!(!control(&params), "nextCloud must not use control lane");
    params["command"]["action"] = json!("cancelConversationSearch");
    assert!(control(&params));

    for method in ["turn/stop", "watch/close", "call/cancel", "input/abandon"] {
        assert_eq!(is_control_lane_request(method, &json!({})), enabled);
        assert!(!is_control_lane_request(
            method,
            &json!({"pad": "x".repeat(CONTROL_BYTES as usize)})
        ));
    }
    for business in [
        "input/retry",
        "queue/move",
        "queue/edit",
        "queue/promote",
        "queue/withdraw",
        "interaction/respond",
        "draft/save",
        "draft/clear",
    ] {
        assert!(
            !is_control_lane_request(business, &json!({})),
            "{business} must stay on the business lane"
        );
    }
}

#[tokio::test]
async fn abort_all_marks_subscriptions_closed_and_prevents_new_desktop_window() {
    let subs = ConnectionSubscriptions::new();
    assert!(!subs.is_closed());
    subs.abort_all();
    assert!(subs.is_closed());
    let stub = Arc::new(crate::ports::StubLodyClientPort::new(Arc::new(
        lody_ports::VirtualClock::new(1_000),
    )));
    let client_port: Arc<dyn lody_client::LodyClientPort> = stub;
    assert!(
        subs.open_desktop_window(&client_port, Arc::new(|_| {}))
            .is_none()
    );
}

#[derive(Default)]
struct SpyE2eeEngine {
    readers: Mutex<HashMap<WorkspaceId, HashSet<String>>>,
    cancelled_workspaces: Mutex<Vec<WorkspaceId>>,
}

#[async_trait]
impl lody_client::ClientE2eeEngine for SpyE2eeEngine {
    fn pinned_mode(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> Option<lody_ports::WorkspaceSecurityMode> {
        Some(lody_ports::WorkspaceSecurityMode::Plaintext)
    }

    fn verify_and_pin_mode(
        &self,
        _workspace_id: &WorkspaceId,
        _next_mode: &lody_ports::WorkspaceSecurityMode,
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

    async fn execute_e2ee_command(
        &self,
        workspace_id: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<ClientReply> {
        match action {
            "desktop_open" => {
                let owner = payload
                    .get("readerOwner")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                self.readers
                    .lock()
                    .entry(workspace_id.clone())
                    .or_default()
                    .insert(owner.clone());
                Ok(ClientReply::Json {
                    schema_version: 1,
                    data: json!({ "workspaceId": workspace_id.0, "readerOwner": owner }),
                })
            }
            "desktop_close" => {
                if let Some(owner) = payload.get("readerOwner").and_then(Value::as_str) {
                    lody_client::ClientE2eeEngine::release_desktop_reader(
                        self,
                        workspace_id,
                        owner,
                    );
                } else {
                    self.readers.lock().remove(workspace_id);
                    self.cancelled_workspaces.lock().push(workspace_id.clone());
                }
                Ok(ClientReply::Json {
                    schema_version: 1,
                    data: json!({ "workspaceId": workspace_id.0, "closed": true }),
                })
            }
            _ => Err(PortError::capability_unavailable("unsupported")),
        }
    }

    fn release_desktop_reader(&self, workspace_id: &WorkspaceId, reader_owner: &str) {
        let mut map = self.readers.lock();
        if let Some(set) = map.get_mut(workspace_id) {
            set.remove(reader_owner);
            if set.is_empty() {
                map.remove(workspace_id);
                drop(map);
                self.cancelled_workspaces.lock().push(workspace_id.clone());
            }
        }
    }
}

struct WindowTestBackend(lody_core::ServerProfile);

#[async_trait]
impl lody_core::AuthAndAccessPort for WindowTestBackend {
    async fn verify_machine_access(
        &self,
        _check: &lody_ports::MachineAccessCheck,
    ) -> PortResult<lody_ports::MachineAccessDecision> {
        Ok(lody_ports::MachineAccessDecision::Allowed)
    }
    async fn verify_delegated_machine_access(
        &self,
        _check: &lody_ports::MachineAccessCheck,
    ) -> PortResult<lody_ports::MachineAccessDecision> {
        Ok(lody_ports::MachineAccessDecision::Allowed)
    }
    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &lody_ports::MachineId,
    ) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<lody_ports::UserId>> {
        Ok(Some(lody_ports::UserId("acct-1".to_owned())))
    }
}

#[async_trait]
impl lody_core::StreamsTokenPort for WindowTestBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<lody_ports::StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl lody_core::LodyControlBackend for WindowTestBackend {
    fn profile(&self) -> &lody_core::ServerProfile {
        &self.0
    }
    fn auth_and_access(&self) -> &dyn lody_core::AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn lody_core::StreamsTokenPort {
        self
    }
}

struct WindowTestBridge;

#[async_trait]
impl lody_client::ClientHostBridge for WindowTestBridge {
    async fn current_auth_token(
        &self,
        _server_id: &lody_core::ServerId,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }
}

struct WindowTestClientPort {
    runtime: Arc<lody_client::LodyClientRuntime>,
    e2ee: Arc<SpyE2eeEngine>,
}

#[async_trait]
impl lody_client::LodyClientPort for WindowTestClientPort {
    async fn start(&self, _: lody_client::ClientStartConfig) -> PortResult<()> {
        Ok(())
    }
    async fn set_active(&self, _: Option<WorkspaceId>) -> PortResult<()> {
        Ok(())
    }
    async fn stop(&self) -> PortResult<()> {
        Ok(())
    }
    async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
        match command {
            ClientCommand::E2ee {
                workspace_id,
                action,
                payload,
            } => {
                lody_client::ClientE2eeEngine::execute_e2ee_command(
                    self.e2ee.as_ref(),
                    &workspace_id,
                    &action,
                    payload,
                )
                .await
            }
            _ => Err(PortError::capability_unavailable("unsupported")),
        }
    }
    async fn subscribe_events(&self) -> PortResult<broadcast::Receiver<lody_client::ClientEvent>> {
        Ok(broadcast::channel(1).1)
    }
    fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
        self.runtime.doc_bridge()
    }
    fn open_desktop_window(self: Arc<Self>, sink: DesktopEventSink) -> Option<Arc<DesktopWindow>> {
        Some(Arc::new(DesktopWindow::new(
            Arc::clone(&self.runtime),
            sink,
        )))
    }
}

fn make_ui_session(server: &Arc<AppServerState>, id: &'static str) -> ReadySessionContext {
    ReadySessionContext {
        server: Arc::clone(server),
        connection_id: id.to_owned(),
        role: ClientRole::UiClient,
        runner_scope: None,
        desktop_epoch: None,
        outbound: Arc::new(OutboundQueue::new(
            crate::queue::OutboundQueueConfig::default(),
        )),
        graceful_closed: Arc::new(AtomicBool::new(false)),
        subscriptions: Arc::new(ConnectionSubscriptions::new()),
        business_cancel: CancellationToken::new(),
        host_preempted: None,
    }
}

#[tokio::test]
async fn dropping_one_ui_client_releases_only_its_e2ee_reader_lease() -> PortResult<()> {
    let dir = tempfile::tempdir().expect("tempdir");
    let (client_io, _server_io) = tokio::io::duplex(4096);
    let repo_client = loro_repo_client::RepoClient::new(
        Box::new(loro_repo_client::FramedStreamTransport::new(client_io)),
        loro_repo_client::ClientOptions::default(),
    );
    let profile = lody_core::ServerProfile {
        server_id: lody_core::ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_owned(),
        discovery: lody_core::WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-router-tests".to_owned(),
            control_api_url: "https://api.lody.ai/api".to_owned(),
            auth_issuer_url: "https://api.lody.ai".to_owned(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: lody_core::BackendCapabilities::local_only(),
        },
        network: lody_core::BackendNetworkPolicy::default(),
    };
    let e2ee = Arc::new(SpyE2eeEngine::default());
    let runtime = Arc::new(lody_client::LodyClientRuntime::new(
        repo_client,
        Arc::new(WindowTestBackend(profile)),
        Arc::new(WindowTestBridge),
        Arc::clone(&e2ee) as Arc<dyn lody_client::ClientE2eeEngine>,
        Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000)),
    ));
    let client_port: Arc<dyn lody_client::LodyClientPort> = Arc::new(WindowTestClientPort {
        runtime,
        e2ee: Arc::clone(&e2ee),
    });
    let ports = Arc::new(crate::ports::AppServerPorts {
        host_control: Arc::new(crate::ports::DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            Arc::clone(&client_port),
        )),
        agent_port: Arc::new(crate::ports::StubAgentRunnerPort::new(
            dir.path().to_path_buf(),
        )),
        client_port,
        clock: Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000)),
        ids: Arc::new(lody_ports::SequentialIdGenerator::new(1)),
    });
    let server = crate::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "test-secret".to_owned(),
        None,
        ports,
        Duration::from_secs(5),
    )?;
    let ws = WorkspaceId("ws-e2ee-shared".to_owned());
    let win_a = make_ui_session(&server, "conn-a");
    let win_b = make_ui_session(&server, "conn-b");

    let ClientReply::Json { data: open_a, .. } = win_a
        .execute_authorized_ui_command(ClientCommand::E2ee {
            workspace_id: ws.clone(),
            action: "desktop_open".to_owned(),
            payload: json!({}),
        })
        .await?
    else {
        panic!("expected json reply");
    };
    let ClientReply::Json { data: open_b, .. } = win_b
        .execute_authorized_ui_command(ClientCommand::E2ee {
            workspace_id: ws.clone(),
            action: "desktop_open".to_owned(),
            payload: json!({}),
        })
        .await?
    else {
        panic!("expected json reply");
    };
    let owner_a = open_a["readerOwner"].as_str().expect("owner_a").to_owned();
    let owner_b = open_b["readerOwner"].as_str().expect("owner_b").to_owned();
    assert_ne!(owner_a, owner_b);

    win_a.subscriptions.abort_all();
    {
        let map = e2ee.readers.lock();
        let set = map.get(&ws).expect("win_b must remain open");
        assert!(!set.contains(&owner_a));
        assert!(set.contains(&owner_b));
    }
    assert!(e2ee.cancelled_workspaces.lock().is_empty());

    win_b.subscriptions.abort_all();
    assert!(!e2ee.readers.lock().contains_key(&ws));
    assert_eq!(e2ee.cancelled_workspaces.lock().as_slice(), &[ws]);
    Ok(())
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn daemon_stop_propagates_drain_timeout_ms_and_dispatch_preserves_p0_and_error_contracts() {
    use crate::assembly::METHOD_AGENT_SUBSYSTEM_ENABLE;
    use crate::queue::QueuedOutboundAction;
    use crate::router::{ConnectionDirective, ConnectionSession};
    use lody_app_protocol::{
        APP_PROTOCOL_VERSION, InitializeParams, InitializedNotification, JsonRpcNotification,
        JsonRpcRequest, METHOD_DAEMON_STOP, METHOD_INITIALIZE, METHOD_INITIALIZED, WirePriority,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let clock: Arc<dyn lody_ports::ClockPort> =
        Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000));
    let ids: Arc<dyn lody_ports::IdGeneratorPort> =
        Arc::new(lody_ports::SequentialIdGenerator::new(1));
    let client_port: Arc<dyn lody_client::LodyClientPort> =
        Arc::new(crate::ports::StubLodyClientPort::new(Arc::clone(&clock)));
    let ports = Arc::new(crate::ports::AppServerPorts {
        host_control: Arc::new(crate::ports::DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            Arc::clone(&client_port),
        )),
        agent_port: Arc::new(crate::ports::StubAgentRunnerPort::new(
            dir.path().to_path_buf(),
        )),
        client_port,
        clock: Arc::clone(&clock),
        ids: Arc::clone(&ids),
    });
    let server = crate::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "test-secret".to_owned(),
        None,
        ports,
        Duration::from_secs(5),
    )
    .expect("server state");

    let outbound = Arc::new(OutboundQueue::new(
        crate::queue::OutboundQueueConfig::default(),
    ));
    let mut session = ConnectionSession::new(
        Arc::clone(&server),
        "conn-host-dispatch".to_owned(),
        false,
        Arc::clone(&outbound),
    );
    let init_req = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::DesktopHost,
                token: "test-secret".to_owned(),
                client_instance_id: "inst-host".to_owned(),
                invocation_token: None,
                capabilities: Vec::new(),
                client_name: None,
                client_version: None,
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("init params"),
        ),
    ))
    .expect("init json");
    assert_eq!(
        session.handle_text(&init_req).await,
        ConnectionDirective::Continue
    );
    while outbound.pop_next_action().is_some() {}

    let initialized = serde_json::to_string(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(
                APP_PROTOCOL_VERSION,
                ClientRole::DesktopHost,
            ))
            .expect("initialized"),
        ),
    ))
    .expect("initialized json");
    assert_eq!(
        session.handle_text(&initialized).await,
        ConnectionDirective::Continue
    );

    // Enable subsystem, then set active turns and call daemon/stop with drainTimeoutMs=90.
    let enable_req = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_AGENT_SUBSYSTEM_ENABLE,
        Some(json!({})),
    ))
    .expect("enable json");
    assert_eq!(
        session.handle_text(&enable_req).await,
        ConnectionDirective::Continue
    );
    while outbound.pop_next_action().is_some() {}

    // Enqueue a P1 response first so P0 preemption by daemon/stop is directly observable.
    outbound.enqueue_json_response(
        WirePriority::P1,
        &JsonRpcResponse::ok(RequestId::Number(999), json!({ "marker": "p1" })),
    );
    server.agent_subsystem.set_test_active_agent_turns(1);
    let stop_req = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_DAEMON_STOP,
        Some(json!({ "drainTimeoutMs": 90 })),
    ))
    .expect("stop json");
    tokio::time::timeout(Duration::from_millis(150), session.handle_text(&stop_req))
        .await
        .expect("daemon/stop must propagate drainTimeoutMs=90 instead of waiting 3000ms");
    server.agent_subsystem.set_test_active_agent_turns(0);
    assert!(!server.agent_subsystem.is_enabled());

    let (QueuedOutboundAction::Wire(first_frame), _, _) =
        outbound.pop_next_action().expect("first frame")
    else {
        panic!("expected wire frame");
    };
    let first_resp: JsonRpcResponse =
        serde_json::from_slice(&first_frame.payload).expect("first json response");
    assert_eq!(
        first_resp.id,
        RequestId::Number(3),
        "daemon/stop P0 reply must preempt queued P1 reply"
    );
    while outbound.pop_next_action().is_some() {}

    // Invalid params preserves INVALID_PARAMS (-32602) with P1 priority (after a queued P0 frame).
    let invalid_req = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(4),
        METHOD_DAEMON_STOP,
        Some(json!({ "drainTimeoutMs": "not-a-number" })),
    ))
    .expect("invalid json");
    assert_eq!(
        session.handle_text(&invalid_req).await,
        ConnectionDirective::Continue
    );
    outbound.enqueue_json_response(
        WirePriority::P0,
        &JsonRpcResponse::ok(RequestId::Number(998), json!({ "marker": "p0" })),
    );
    let (QueuedOutboundAction::Wire(p0_first), _, _) =
        outbound.pop_next_action().expect("p0 frame")
    else {
        panic!("expected p0 wire frame");
    };
    let p0_resp: JsonRpcResponse = serde_json::from_slice(&p0_first.payload).expect("p0 response");
    assert_eq!(p0_resp.id, RequestId::Number(998));

    let (QueuedOutboundAction::Wire(invalid_frame), _, _) =
        outbound.pop_next_action().expect("invalid params frame")
    else {
        panic!("expected invalid params wire frame");
    };
    let resp: JsonRpcResponse =
        serde_json::from_slice(&invalid_frame.payload).expect("json response");
    assert_eq!(resp.id, RequestId::Number(4));
    assert_eq!(resp.error.expect("error").code, error_codes::INVALID_PARAMS);

    // Direct ReadySessionContext dispatch of unknown method preserves METHOD_NOT_FOUND (-32601).
    let ui_ctx = make_ui_session(&server, "conn-ui-unknown");
    ui_ctx
        .dispatch_ui_client(
            RpcCall {
                id: RequestId::Number(5),
                req_id_str: "5",
                method: "unknown/ui-method",
                workspace_id: None,
                start_ms: 0,
            },
            json!({}),
            DispatchLane::Business,
            #[cfg(feature = "desktop-next")]
            None,
            #[cfg(feature = "desktop-next")]
            None,
        )
        .await;
    let (QueuedOutboundAction::Wire(unknown_frame), _, _) =
        ui_ctx.outbound.pop_next_action().expect("unknown frame")
    else {
        panic!("expected unknown method wire frame");
    };
    let unknown_resp: JsonRpcResponse =
        serde_json::from_slice(&unknown_frame.payload).expect("unknown response");
    assert_eq!(unknown_resp.id, RequestId::Number(5));
    assert_eq!(
        unknown_resp.error.expect("unknown error").code,
        error_codes::METHOD_NOT_FOUND
    );

    // Idempotent disconnect/teardown leaves server diagnostics clean.
    session.shutdown_in_flight().await;
    session.on_disconnect();
    session.on_disconnect();
}

#[test]
fn client_execute_trace_metadata_and_slow_rpc_diagnostics_capture_op_and_workspace() {
    use crate::diagnostics::{
        DiagnosticTracker, SLOW_RPC_WARN_MS, emit_rpc_error_diagnostic_with_op,
        emit_slow_rpc_diagnostic,
    };
    use crate::router_helpers::{extract_client_command_trace_meta, extract_workspace_id};

    // Nested desktopWorkspace payload carries workspaceId for RPC correlation.
    let nested_params = json!({
        "command": {
            "domain": "extended",
            "namespace": "desktopWorkspace",
            "action": "roostReadPage",
            "payload": {
                "workspaceId": "ws-nested-1",
                "sessionId": "sess-abc-123"
            }
        }
    });
    assert_eq!(
        extract_workspace_id(&nested_params).as_deref(),
        Some("ws-nested-1")
    );

    let roost_cmd = ClientCommand::Extended {
        namespace: "desktopWorkspace".to_owned(),
        action: "roostReadPage".to_owned(),
        schema_version: 1,
        payload: json!({
            "workspaceId": "ws-nested-1",
            "sessionId": "sess-abc-123"
        }),
    };
    let (op, ws, sid) = extract_client_command_trace_meta(&roost_cmd);
    assert_eq!(op, "desktopWorkspace.roostReadPage");
    assert_eq!(ws.as_deref(), Some("ws-nested-1"));
    assert_eq!(sid.as_deref(), Some("sess-abc-123"));

    // Arbitrary free-text / whitespace is never emitted as a trace session_id.
    let unsafe_cmd = ClientCommand::Extended {
        namespace: "desktopWorkspace".to_owned(),
        action: "commit".to_owned(),
        schema_version: 1,
        payload: json!({
            "workspaceId": "ws-nested-1",
            "sessionId": "contains spaces / secret text"
        }),
    };
    let (_, _, unsafe_sid) = extract_client_command_trace_meta(&unsafe_cmd);
    assert_eq!(unsafe_sid, None);

    let e2ee_cmd = ClientCommand::E2ee {
        workspace_id: WorkspaceId("ws-e2ee-2".to_owned()),
        action: "desktop_open".to_owned(),
        payload: json!({}),
    };
    let (e2ee_op, e2ee_ws, e2ee_sid) = extract_client_command_trace_meta(&e2ee_cmd);
    assert_eq!(e2ee_op, "e2ee.desktop_open");
    assert_eq!(e2ee_ws.as_deref(), Some("ws-e2ee-2"));
    assert_eq!(e2ee_sid, None);

    let tracker = DiagnosticTracker::new(1_000);
    let clock = lody_ports::VirtualClock::new(2_500);
    emit_slow_rpc_diagnostic(
        &tracker,
        2_500,
        "conn-1",
        ClientRole::UiClient,
        "req-1",
        METHOD_CLIENT_EXECUTE,
        Some("desktopWorkspace.roostReadPage"),
        Some("ws-nested-1"),
        Some("sess-abc-123"),
        SLOW_RPC_WARN_MS + 250,
    );
    emit_rpc_error_diagnostic_with_op(
        &tracker,
        &clock,
        "conn-1",
        Some(ClientRole::UiClient),
        "req-2",
        METHOD_CLIENT_EXECUTE,
        Some("e2ee.desktop_open"),
        Some("ws-e2ee-2"),
        None,
        2_000,
        ErrorClass::Actionable,
        -32004,
        "e2ee_missing-binding",
    );

    let events = tracker.recent_events();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].event, "slow_rpc");
    assert_eq!(events[0].workspace_id.as_deref(), Some("ws-nested-1"));
    assert!(events[0].summary.contains("desktopWorkspace.roostReadPage"));
    assert_eq!(events[1].event, "rpc_error");
    assert_eq!(events[1].workspace_id.as_deref(), Some("ws-e2ee-2"));
    assert!(events[1].summary.contains("e2ee.desktop_open"));
}

#[cfg(feature = "desktop-next")]
#[test]
fn canonical_ui_control_lane_and_arrival_registry_prevent_overtake() {
    for method in [
        METHOD_WORKSPACE_DETACH,
        METHOD_WATCH_CLOSE,
        METHOD_CALL_CANCEL,
        METHOD_TURN_STOP,
        METHOD_ATTACHMENT_CANCEL,
        lody_app_protocol::METHOD_VIEW_ACK,
    ] {
        assert!(
            is_control_lane_request(method, &json!({})),
            "{method} must use control lane"
        );
        assert!(
            !is_control_lane_request(method, &json!({"pad": "x".repeat(CONTROL_BYTES as usize)})),
            "{method} over CONTROL_BYTES must not use control lane"
        );
    }
    for method in [
        METHOD_WORKSPACE_ATTACH,
        METHOD_VIEW_WATCH,
        METHOD_VIEW_READ,
        METHOD_INPUT_SUBMIT,
        METHOD_ATTACHMENT_STAGE,
    ] {
        assert!(
            !is_control_lane_request(method, &json!({})),
            "{method} must stay on business lane"
        );
    }

    let subs = ConnectionSubscriptions::new();
    let open_tok = subs.register_open(10);
    assert!(!open_tok.is_cancelled());
    assert!(subs.mark_watch_closed(10));
    assert!(open_tok.is_cancelled());
    let late_open = subs.register_open(10);
    assert!(
        late_open.is_cancelled(),
        "closed tombstone must block late open"
    );

    let read_tok = subs.register_read(11);
    assert!(!read_tok.is_cancelled());
    assert!(subs.mark_read_cancelled(11));
    assert!(read_tok.is_cancelled());
    assert!(!subs.mark_read_cancelled(11));

    let pending_open = subs.register_open(12);
    let pending_read = subs.register_read(13);
    subs.reset_arrivals();
    assert!(pending_open.is_cancelled());
    assert!(pending_read.is_cancelled());
    let reopened = subs.register_open(10);
    assert!(
        !reopened.is_cancelled(),
        "reset_arrivals must clear closed tombstones before a newly attached scope reuses watch IDs"
    );
}

#[tokio::test]
async fn request_task_panic_returns_internal_for_reads_and_unconfirmed_for_writes() {
    use crate::queue::{OutboundQueueConfig, QueuedOutboundAction};
    use crate::router::{ConnectionSession, ServerPhase};
    use crate::router_dispatch::PendingRequestWork;

    let dir = tempfile::tempdir().expect("tempdir");
    let clock: Arc<dyn lody_ports::ClockPort> =
        Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000));
    let ids: Arc<dyn lody_ports::IdGeneratorPort> =
        Arc::new(lody_ports::SequentialIdGenerator::new(1));
    let client_port: Arc<dyn lody_client::LodyClientPort> =
        Arc::new(crate::ports::StubLodyClientPort::new(Arc::clone(&clock)));
    let ports = Arc::new(crate::ports::AppServerPorts {
        host_control: Arc::new(crate::ports::DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            Arc::clone(&client_port),
        )),
        agent_port: Arc::new(crate::ports::StubAgentRunnerPort::new(
            dir.path().to_path_buf(),
        )),
        client_port,
        clock,
        ids,
    });
    let server = crate::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "test-secret".to_owned(),
        None,
        ports,
        Duration::from_secs(5),
    )
    .expect("server state");
    assert_eq!(server.shutdown.phase(), ServerPhase::Serving);

    let outbound = Arc::new(OutboundQueue::new(OutboundQueueConfig::default()));
    let session = ConnectionSession::new(
        Arc::clone(&server),
        "conn-panic-test".to_owned(),
        false,
        Arc::clone(&outbound),
    );
    let ctx = Arc::new(make_ui_session(&server, "conn-panic-test"));

    // Read-only method panic -> INTERNAL_ERROR, code="internal", retryable=false, arrival slot cleared.
    #[cfg(feature = "desktop-next")]
    let read_tok = ctx.subscriptions.register_read(7);
    let read_work = PendingRequestWork::TestPanic {
        ctx: Arc::clone(&ctx),
        lane: DispatchLane::Business,
        id: RequestId::Number(7),
        req_id_str: "7".to_owned(),
        method: lody_app_protocol::METHOD_VIEW_READ.to_owned(),
        workspace_id: Some("ws-1".to_owned()),
        req_start_ms: 0,
        #[cfg(feature = "desktop-next")]
        next_cancel: Some(read_tok),
        message: "injected read panic",
    };
    session.spawn_bounded_work_for_test(read_work);
    let Some((QueuedOutboundAction::Wire(read_frame), _, _)) =
        tokio::time::timeout(Duration::from_secs(2), ctx.outbound.next_action())
            .await
            .expect("read panic reply must arrive immediately")
    else {
        panic!("expected wire frame for read panic");
    };
    let read_json: Value = serde_json::from_slice(&read_frame.payload).expect("valid json");
    assert_eq!(read_json["error"]["code"], error_codes::INTERNAL_ERROR);
    assert_eq!(read_json["error"]["data"]["code"], "internal");
    assert_eq!(read_json["error"]["data"]["retryable"], false);
    #[cfg(feature = "desktop-next")]
    assert!(!ctx.subscriptions.mark_read_cancelled(7));

    // Write method panic -> UNAVAILABLE, code="unconfirmed", retryable=false.
    let write_work = PendingRequestWork::TestPanic {
        ctx: Arc::clone(&ctx),
        lane: DispatchLane::Business,
        id: RequestId::Number(8),
        req_id_str: "8".to_owned(),
        method: lody_app_protocol::METHOD_INPUT_SUBMIT.to_owned(),
        workspace_id: Some("ws-1".to_owned()),
        req_start_ms: 0,
        #[cfg(feature = "desktop-next")]
        next_cancel: None,
        message: "injected write panic",
    };
    session.spawn_bounded_work_for_test(write_work);
    let Some((QueuedOutboundAction::Wire(write_frame), _, _)) =
        tokio::time::timeout(Duration::from_secs(2), ctx.outbound.next_action())
            .await
            .expect("write panic reply must arrive immediately")
    else {
        panic!("expected wire frame for write panic");
    };
    let write_json: Value = serde_json::from_slice(&write_frame.payload).expect("valid json");
    assert_eq!(write_json["error"]["code"], error_codes::UNAVAILABLE);
    assert_eq!(write_json["error"]["data"]["code"], "unconfirmed");
    assert_eq!(write_json["error"]["data"]["retryable"], false);
}
