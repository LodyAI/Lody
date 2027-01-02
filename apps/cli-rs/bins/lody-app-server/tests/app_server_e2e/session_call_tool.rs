use super::*;

fn build_scripted_acp_binary() -> std::path::PathBuf {
    static BUILT: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    BUILT
        .get_or_init(|| {
            let workspace_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .canonicalize()
                .expect("workspace root");
            let profile_dir = std::env::current_exe()
                .ok()
                .and_then(|exe| {
                    exe.ancestors()
                        .skip(1)
                        .find(|p| {
                            p.join(".cargo-lock").is_file()
                                || p.file_name()
                                    .and_then(|n| n.to_str())
                                    .is_some_and(|n| matches!(n, "debug" | "release"))
                        })
                        .map(std::path::Path::to_path_buf)
                })
                .unwrap_or_else(|| workspace_dir.join("target").join("debug"));
            let bin_name = if cfg!(windows) {
                "lody-scripted-acp.exe"
            } else {
                "lody-scripted-acp"
            };
            let bin_path = profile_dir.join(bin_name);
            if !bin_path.exists() {
                let mut cmd = std::process::Command::new(env!("CARGO"));
                cmd.current_dir(&workspace_dir).args([
                    "build",
                    "-p",
                    "lody-scripted-acp",
                    "-j",
                    "2",
                ]);
                if profile_dir.file_name().and_then(|n| n.to_str()) == Some("release") {
                    cmd.arg("--release");
                }
                if let Some(target_dir) = profile_dir.parent() {
                    cmd.arg("--target-dir").arg(target_dir);
                }
                let status = cmd.status().expect("cargo build lody-scripted-acp");
                assert!(status.success());
            }
            assert!(bin_path.exists(), "expected binary at {:?}", bin_path);
            bin_path
        })
        .clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn app_server_session_call_tool_executes_real_tools_and_enforces_scope_and_active_turn() {
    use lody_app::{AppCommand, AppQuery, AppResponse};
    use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
    use lody_ports::{CustomCommandSpec, SessionId, TurnId, VerifiedPrincipal, WorkspaceId};

    let acp_bin = build_scripted_acp_binary();
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("session-call-tool.sock");
    let barrier_dir = dir.path().join("hold-barrier");
    fs::create_dir_all(&barrier_dir).expect("mkdir barrier");
    let event_log = dir.path().join("events.jsonl");

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-session-call-tool".to_string(),
        Some("startup-unscoped-runner-secret".to_string()),
        clock,
        ids,
    );
    cfg.initial_agent_subsystem_enabled = true;
    cfg.daemon_config.use_storage_lease = false;
    let state = build_assembled_server_state(cfg)
        .await
        .expect("build assembled server");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start uds");

    // 1. DesktopHost mints tokens: UiClient and DesktopHost are forbidden from session/call-tool,
    //    and an unscoped AgentRunner (startup token without invocation_token) must also fail closed.
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-session-call-tool",
        None,
        "desktop-sct",
    )
    .await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_UI_MINT_TOKEN,
        Some(
            serde_json::to_value(UiMintTokenParams {
                window_label: Some("w-sct".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let ui_minted: UiMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("ui mint")
            .result
            .expect("ui mint res"),
    )
    .expect("decode ui mint");

    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &ui_minted.ui_token,
        None,
        "ui-sct",
    )
    .await;

    for (label, client, req_id) in [("DesktopHost", &mut host, 2), ("UiClient", &mut ui, 3)] {
        client
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(req_id),
                METHOD_SESSION_CALL_TOOL,
                Some(json!({
                    "workspaceId": "ws-sct",
                    "sessionId": "sess-sct-1",
                    "turnId": "turn-sct-1",
                    "toolName": "lody_session_list",
                    "arguments": {}
                })),
            ))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(client.recv_text_json().await).expect("resp");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "{label} must be forbidden from calling session/call-tool"
        );
    }

    // Start a real active session turn in DaemonRuntime before minting the invocation scope.
    let runtime = state
        .agent_subsystem
        .active_runtime()
        .expect("active runtime");
    let ws_id = WorkspaceId("ws-sct".to_string());
    let sid = SessionId("sess-sct-1".to_string());
    let tid = TurnId("turn-sct-1".to_string());
    runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: None,
            },
            AppCommand::CreateSession {
                workspace_id: ws_id.clone(),
                session_id: sid.clone(),
                turn_id: tid.clone(),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "custom".to_string(),
                custom_acp: Some(CustomCommandSpec {
                    command: acp_bin,
                    args: vec![event_log.to_string_lossy().into_owned()],
                }),
                mcp_server_ids: Vec::new(),
                prompt: format!("[SCRIPTED:HOLD:{}]", barrier_dir.display()),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create active session");

    let entered_path = barrier_dir.join("entered");
    tokio::time::timeout(Duration::from_secs(10), async {
        while !entered_path.exists() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("scripted ACP did not enter HOLD barrier");

    // Unscoped AgentRunner (startup token, no invocation_token) must fail closed even on active session.
    let mut unscoped_runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut unscoped_runner,
        ClientRole::AgentRunner,
        "startup-unscoped-runner-secret",
        None,
        "runner-unscoped",
    )
    .await;
    unscoped_runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_SESSION_CALL_TOOL,
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: sid.0.clone(),
                    turn_id: Some(tid.0.clone()),
                    tool_name: "lody_session_list".to_string(),
                    arguments: json!({}),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let unscoped_resp: JsonRpcResponse =
        serde_json::from_value(unscoped_runner.recv_text_json().await).expect("unscoped resp");
    assert_eq!(
        unscoped_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN),
        "unscoped AgentRunner must be forbidden from session/call-tool"
    );

    // Direct DaemonAgentRunnerPort::session_call_tool without scope also fails closed.
    let direct_unscoped_err = state
        .ports
        .agent_port
        .session_call_tool(
            SessionCallToolParams {
                workspace_id: ws_id.0.clone(),
                session_id: sid.0.clone(),
                turn_id: Some(tid.0.clone()),
                tool_name: "lody_session_list".to_string(),
                arguments: json!({}),
            },
            None,
        )
        .await
        .expect_err("direct unscoped session_call_tool must fail");
    assert_eq!(direct_unscoped_err.kind, PortErrorKind::Forbidden);

    // Mint scoped AgentRunner tokens for the active (ws-sct, sess-sct-1, turn-sct-1).
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(20),
        METHOD_RUNNER_MINT_TOKEN,
        Some(
            serde_json::to_value(RunnerMintTokenParams {
                workspace_id: Some(ws_id.0.clone()),
                session_id: Some(sid.0.clone()),
                turn_id: Some(tid.0.clone()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let minted: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("runner mint")
            .result
            .expect("mint res"),
    )
    .expect("decode mint");

    let mut runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut runner,
        ClientRole::AgentRunner,
        &minted.runner_token,
        minted.invocation_token.as_deref(),
        "runner-sct",
    )
    .await;

    // 2. Real tool execution: lody_session_status_many returns live busy state (not echoed input).
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(30),
            METHOD_SESSION_CALL_TOOL,
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: sid.0.clone(),
                    turn_id: None,
                    tool_name: "lody_session_status_many".to_string(),
                    arguments: json!({ "sessionIds": [&sid.0] }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let status_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("status resp");
    assert!(status_resp.error.is_none(), "{:?}", status_resp.error);
    let status_res: lody_app_protocol::SessionCallToolResult =
        serde_json::from_value(status_resp.result.expect("status result")).expect("decode");
    assert!(status_res.ok, "{:?}", status_res.output);
    assert_eq!(status_res.output["type"], "session/tool-result");
    assert_eq!(status_res.output["isError"], false);
    let status_text = status_res.output["content"][0]["text"]
        .as_str()
        .expect("status text");
    let status_payload: Value = serde_json::from_str(status_text).expect("parse status json");
    assert_eq!(status_payload["items"][0]["sessionId"], sid.0);
    assert_eq!(status_payload["items"][0]["ok"], true);
    assert_eq!(
        status_payload["items"][0]["value"]["execution"]["executionState"],
        "busy"
    );
    assert_eq!(
        status_payload["items"][0]["value"]["execution"]["activeTurnId"],
        tid.0
    );

    // 2b. lody_session_list executes against live runtime state and includes the active session.
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(33),
            METHOD_SESSION_CALL_TOOL,
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: sid.0.clone(),
                    turn_id: Some(tid.0.clone()),
                    tool_name: "lody_session_list".to_string(),
                    arguments: json!({}),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let list_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("list resp");
    assert!(list_resp.error.is_none(), "{:?}", list_resp.error);
    let list_res: lody_app_protocol::SessionCallToolResult =
        serde_json::from_value(list_resp.result.expect("list result")).expect("decode");
    assert!(list_res.ok, "{:?}", list_res.output);
    let list_payload: Value = serde_json::from_str(
        list_res.output["content"][0]["text"]
            .as_str()
            .expect("list text"),
    )
    .expect("parse list json");
    assert!(
        list_payload["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(|it| it["id"] == sid.0)),
        "expected lody_session_list to include active session {}: {}",
        sid.0,
        list_payload
    );

    // 3. Real side-effecting tool: lody_report_preview_candidate mutates DaemonRuntime preview state.
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(31),
            METHOD_SESSION_CALL_TOOL,
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: sid.0.clone(),
                    turn_id: Some(tid.0.clone()),
                    tool_name: "lody_report_preview_candidate".to_string(),
                    arguments: json!({
                        "host": "127.0.0.1",
                        "port": 4455,
                        "protocol": "http"
                    }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let preview_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("preview resp");
    assert!(preview_resp.error.is_none(), "{:?}", preview_resp.error);
    let preview_res: lody_app_protocol::SessionCallToolResult =
        serde_json::from_value(preview_resp.result.expect("preview result")).expect("decode");
    assert!(preview_res.ok, "{:?}", preview_res.output);
    let AppResponse::PreviewCandidatesListed { candidates } = runtime
        .query_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: None,
            },
            AppQuery::ListPreviewCandidates {
                workspace_id: ws_id.clone(),
            },
        )
        .await
        .expect("list preview candidates")
    else {
        panic!("expected PreviewCandidatesListed");
    };
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].session_id, sid);
    assert_eq!(candidates[0].port, 4455);

    // 4. Tool-level failure returns ok: false and output.isError: true.
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(32),
            METHOD_SESSION_CALL_TOOL,
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: sid.0.clone(),
                    turn_id: Some(tid.0.clone()),
                    tool_name: "lody_session_status_many".to_string(),
                    arguments: json!({ "sessionIds": [] }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let tool_err_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("tool err resp");
    assert!(tool_err_resp.error.is_none(), "{:?}", tool_err_resp.error);
    let tool_err_res: lody_app_protocol::SessionCallToolResult =
        serde_json::from_value(tool_err_resp.result.expect("tool err result")).expect("decode");
    assert!(!tool_err_res.ok, "{:?}", tool_err_res.output);
    assert_eq!(tool_err_res.output["type"], "session/tool-result");
    assert_eq!(tool_err_res.output["isError"], true);

    // 5. Unsupported tools, empty targets, mismatched scope, and attachments without workdir fail closed.
    for (req_id, params, expected_code) in [
        (
            40,
            json!({
                "workspaceId": ws_id.0,
                "sessionId": sid.0,
                "turnId": tid.0,
                "toolName": "nonexistent_tool",
                "arguments": {}
            }),
            error_codes::INVALID_PARAMS,
        ),
        (
            41,
            json!({
                "workspaceId": ws_id.0,
                "sessionId": sid.0,
                "turnId": tid.0,
                "toolName": "lody_help",
                "arguments": {}
            }),
            error_codes::INVALID_PARAMS,
        ),
        (
            42,
            json!({
                "workspaceId": ws_id.0,
                "sessionId": sid.0,
                "turnId": tid.0,
                "toolName": "",
                "arguments": {}
            }),
            error_codes::INVALID_PARAMS,
        ),
        (
            43,
            json!({
                "workspaceId": ws_id.0,
                "sessionId": "sess-OTHER",
                "turnId": tid.0,
                "toolName": "lody_session_list",
                "arguments": {}
            }),
            error_codes::FORBIDDEN,
        ),
        (
            44,
            json!({
                "workspaceId": "ws-OTHER",
                "sessionId": sid.0,
                "turnId": tid.0,
                "toolName": "lody_session_list",
                "arguments": {}
            }),
            error_codes::FORBIDDEN,
        ),
        (
            45,
            json!({
                "workspaceId": ws_id.0,
                "sessionId": sid.0,
                "turnId": "turn-OTHER",
                "toolName": "lody_session_list",
                "arguments": {}
            }),
            error_codes::FORBIDDEN,
        ),
        (
            46,
            json!({
                "workspaceId": ws_id.0,
                "sessionId": sid.0,
                "turnId": tid.0,
                "toolName": "lody_session_chat",
                "arguments": { "sessionId": sid.0, "prompt": "hi", "attachments": [] }
            }),
            error_codes::UNAVAILABLE,
        ),
    ] {
        runner
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(req_id),
                METHOD_SESSION_CALL_TOOL,
                Some(params),
            ))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("err resp");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(expected_code),
            "unexpected error for req_id={req_id}: {:?}",
            resp.error
        );
    }

    // 6. Release the HOLD barrier and wait for the turn to settle; the now-stale invocation_token
    //    must be rejected with FORBIDDEN rather than continuing to call tools after turn completion.
    fs::write(barrier_dir.join("release"), "done").expect("release barrier");
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let Ok(AppResponse::SessionStatuses { statuses }) = runtime
                .query_async(
                    &VerifiedPrincipal::LocalHost {
                        caller_pid: None,
                        account_id: None,
                    },
                    AppQuery::GetSessionStatuses {
                        workspace_id: ws_id.clone(),
                        session_ids: vec![sid.clone()],
                    },
                )
                .await
            else {
                panic!("GetSessionStatuses failed");
            };
            if statuses
                .first()
                .is_some_and(|s| s.execution_state == "idle")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("session did not settle to idle");

    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(50),
            METHOD_SESSION_CALL_TOOL,
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: sid.0.clone(),
                    turn_id: Some(tid.0.clone()),
                    tool_name: "lody_session_list".to_string(),
                    arguments: json!({}),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let stale_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("stale resp");
    assert_eq!(
        stale_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN),
        "stale invocation scope after turn completion must fail closed: {:?}",
        stale_resp.error
    );

    server.shutdown().await;
    state.agent_subsystem.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn app_server_session_call_tool_enforces_trusted_account_and_prevents_side_effects() {
    use lody_app::{AppCommand, AppQuery, AppResponse};
    use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, LodyControlBackend, ServerId, ServerProfile,
        StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        BackendNetworkPolicy, CustomCommandSpec, MachineAccessCheck, MachineAccessDecision,
        MachineId, PortResult, SessionId, StreamsSyncToken, TurnId, UserId, VerifiedPrincipal,
        WorkspaceId,
    };
    use parking_lot::RwLock;

    struct ToggleAuthPort {
        current_user: Arc<RwLock<Option<UserId>>>,
    }

    #[async_trait::async_trait]
    impl AuthAndAccessPort for ToggleAuthPort {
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
            Ok(self.current_user.read().clone())
        }
    }

    struct StubStreams;

    #[async_trait::async_trait]
    impl StreamsTokenPort for StubStreams {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(lody_ports::PortError::capability_unavailable("streams"))
        }
    }

    struct ToggleControlBackend {
        profile: ServerProfile,
        auth: ToggleAuthPort,
        streams: StubStreams,
    }

    impl LodyControlBackend for ToggleControlBackend {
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

    let acp_bin = build_scripted_acp_binary();
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("acct-guard.sock");
    let barrier_dir = dir.path().join("barrier");
    let event_log = dir.path().join("events.jsonl");
    std::fs::create_dir_all(&barrier_dir).expect("barrier dir");

    let current_user = Arc::new(RwLock::new(None));
    let profile = ServerProfile {
        server_id: ServerId("test-connected".to_string()),
        server_origin: "https://api.example.test".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "test-connected".to_string(),
            control_api_url: "https://api.example.test/api".to_string(),
            auth_issuer_url: "https://api.example.test".to_string(),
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
    };
    let control_backend: Arc<dyn LodyControlBackend> = Arc::new(ToggleControlBackend {
        profile: profile.clone(),
        auth: ToggleAuthPort {
            current_user: Arc::clone(&current_user),
        },
        streams: StubStreams,
    });

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-acct-guard".to_string(),
        None,
        Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
        Arc::clone(&ids) as Arc<dyn lody_ports::IdGeneratorPort>,
    );
    cfg.server_profile = Some(profile);
    cfg.control_backend = Some(control_backend);
    cfg.initial_agent_subsystem_enabled = true;
    cfg.daemon_config.use_storage_lease = false;
    let state = build_assembled_server_state(cfg)
        .await
        .expect("build connected assembled server");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start uds");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-acct-guard",
        None,
        "desktop-acct-guard",
    )
    .await;

    let runtime = state
        .agent_subsystem
        .active_runtime()
        .expect("agentSubsystem runtime active");
    let ws_id = WorkspaceId("ws-conn".to_string());
    let owner_uid = UserId("desktop-owner".to_string());
    let owner_sid = SessionId("sess-owner".to_string());
    let owner_tid = TurnId("turn-owner".to_string());
    let other_sid = SessionId("sess-other".to_string());
    let other_tid = TurnId("turn-other".to_string());

    for (sid, tid, uid) in [
        (&owner_sid, &owner_tid, &owner_uid),
        (&other_sid, &other_tid, &UserId("other-user".to_string())),
    ] {
        let sess_barrier = barrier_dir.join(&sid.0);
        std::fs::create_dir_all(&sess_barrier).expect("session barrier dir");
        runtime
            .execute_async(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: Some(uid.clone()),
                },
                AppCommand::CreateSession {
                    workspace_id: ws_id.clone(),
                    session_id: sid.clone(),
                    turn_id: tid.clone(),
                    local_project_id: None,
                    base_branch: None,
                    new_branch: None,
                    use_worktree: false,
                    adapter_id: "custom".to_string(),
                    custom_acp: Some(CustomCommandSpec {
                        command: acp_bin.clone(),
                        args: vec![event_log.to_string_lossy().into_owned()],
                    }),
                    mcp_server_ids: Vec::new(),
                    prompt: format!("[SCRIPTED:HOLD:{}]", sess_barrier.display()),
                    title: None,
                    mode_id: None,
                    model_id: None,
                },
            )
            .await
            .expect("start active turn");
        let entered = sess_barrier.join("entered");
        tokio::time::timeout(Duration::from_secs(10), async {
            while !entered.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("scripted ACP did not enter HOLD for {}", sid.0));
    }

    async fn mint_runner(
        host: &mut RawPipeClient,
        req_id: i64,
        ws_id: &WorkspaceId,
        sid: &SessionId,
        tid: &TurnId,
    ) -> RunnerMintTokenResult {
        host.send_json(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            METHOD_RUNNER_MINT_TOKEN,
            Some(
                serde_json::to_value(RunnerMintTokenParams {
                    workspace_id: Some(ws_id.0.clone()),
                    session_id: Some(sid.0.clone()),
                    turn_id: Some(tid.0.clone()),
                    ttl_ms: Some(60_000),
                })
                .expect("ser"),
            ),
        ))
        .await;
        let minted: JsonRpcResponse =
            serde_json::from_value(host.recv_text_json().await).expect("mint resp");
        serde_json::from_value(minted.result.expect("mint token")).expect("decode")
    }
    let owner_mint = mint_runner(&mut host, 1, &ws_id, &owner_sid, &owner_tid).await;
    let other_mint = mint_runner(&mut host, 2, &ws_id, &other_sid, &other_tid).await;

    let mut owner_runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut owner_runner,
        ClientRole::AgentRunner,
        &owner_mint.runner_token,
        owner_mint.invocation_token.as_deref(),
        "runner-owner",
    )
    .await;

    let mut other_runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut other_runner,
        ClientRole::AgentRunner,
        &other_mint.runner_token,
        other_mint.invocation_token.as_deref(),
        "runner-other",
    )
    .await;

    let preview_candidates_empty = || async {
        let AppResponse::PreviewCandidatesListed { candidates } = runtime
            .query_async(
                &VerifiedPrincipal::LocalHost {
                    caller_pid: None,
                    account_id: Some(owner_uid.clone()),
                },
                AppQuery::ListPreviewCandidates {
                    workspace_id: ws_id.clone(),
                },
            )
            .await
            .expect("list preview candidates")
        else {
            panic!("expected PreviewCandidatesListed");
        };
        candidates.is_empty()
    };

    // 1. Unauthenticated account (`current_user == None`) fails closed with zero side effects.
    owner_runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(9101),
            "session/call-tool",
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: owner_sid.0.clone(),
                    turn_id: Some(owner_tid.0.clone()),
                    tool_name: "lody_report_preview_candidate".to_string(),
                    arguments: json!({
                        "targetUrl": "http://127.0.0.1:4321",
                        "label": "must-not-succeed-unauth"
                    }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let unauth_resp: JsonRpcResponse =
        serde_json::from_value(owner_runner.recv_text_json().await).expect("unauth resp");
    assert_eq!(
        unauth_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::UNAUTHORIZED),
        "unauthenticated account must fail closed: {:?}",
        unauth_resp.error
    );
    assert!(preview_candidates_empty().await);

    // 2. Authenticated account (`desktop-owner`): owner read-only tools succeed, mismatched user fails without side effects.
    *current_user.write() = Some(owner_uid.clone());
    owner_runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(9105),
            "session/call-tool",
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: owner_sid.0.clone(),
                    turn_id: Some(owner_tid.0.clone()),
                    tool_name: "lody_session_status_many".to_string(),
                    arguments: json!({ "sessionIds": [owner_sid.0.clone()] }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let ok_resp: JsonRpcResponse =
        serde_json::from_value(owner_runner.recv_text_json().await).expect("ok status resp");
    let ok_status: lody_app_protocol::SessionCallToolResult = serde_json::from_value(
        ok_resp
            .result
            .expect("authorized owner read-only status must succeed"),
    )
    .expect("decode status");
    assert!(ok_status.ok);

    other_runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(9102),
            "session/call-tool",
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: other_sid.0.clone(),
                    turn_id: Some(other_tid.0.clone()),
                    tool_name: "lody_session_status_many".to_string(),
                    arguments: json!({ "sessionIds": [other_sid.0.clone()] }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let mismatch_read: JsonRpcResponse =
        serde_json::from_value(other_runner.recv_text_json().await).expect("mismatch read resp");
    assert_eq!(
        mismatch_read.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN),
        "mismatched active turn user must be forbidden: {:?}",
        mismatch_read.error
    );

    other_runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(9103),
            "session/call-tool",
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: other_sid.0.clone(),
                    turn_id: Some(other_tid.0.clone()),
                    tool_name: "lody_report_preview_candidate".to_string(),
                    arguments: json!({
                        "targetUrl": "http://127.0.0.1:4321",
                        "label": "must-not-succeed-mismatch"
                    }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let mismatch_preview: JsonRpcResponse =
        serde_json::from_value(other_runner.recv_text_json().await).expect("mismatch preview resp");
    assert_eq!(
        mismatch_preview.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN),
        "mismatched preview candidate call must be forbidden: {:?}",
        mismatch_preview.error
    );
    assert!(
        preview_candidates_empty().await,
        "rejected mismatch must not record preview candidate side effects"
    );

    // 2b. Account switch A -> B on live server: new login succeeds on B's turn and rejects old owner A.
    *current_user.write() = Some(UserId("other-user".to_string()));
    other_runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(9106),
            "session/call-tool",
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: other_sid.0.clone(),
                    turn_id: Some(other_tid.0.clone()),
                    tool_name: "lody_session_status_many".to_string(),
                    arguments: json!({ "sessionIds": [other_sid.0.clone()] }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let switched_ok: JsonRpcResponse =
        serde_json::from_value(other_runner.recv_text_json().await).expect("switched ok resp");
    let switched_status: lody_app_protocol::SessionCallToolResult = serde_json::from_value(
        switched_ok
            .result
            .expect("switched login B on B turn must succeed"),
    )
    .expect("decode switched status");
    assert!(switched_status.ok);

    owner_runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(9107),
            "session/call-tool",
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: ws_id.0.clone(),
                    session_id: owner_sid.0.clone(),
                    turn_id: Some(owner_tid.0.clone()),
                    tool_name: "lody_report_preview_candidate".to_string(),
                    arguments: json!({
                        "targetUrl": "http://127.0.0.1:4321",
                        "label": "must-fail-after-switch"
                    }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let old_owner_err: JsonRpcResponse =
        serde_json::from_value(owner_runner.recv_text_json().await).expect("old owner err");
    assert_eq!(
        old_owner_err.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN),
        "old owner A must be forbidden after switching login to B: {:?}",
        old_owner_err.error
    );
    assert!(
        preview_candidates_empty().await,
        "rejected post-switch call must not record preview candidate side effects"
    );

    for sid in [&owner_sid, &other_sid] {
        std::fs::write(barrier_dir.join(&sid.0).join("release"), "done").expect("release");
    }
    server.shutdown().await;
    state.agent_subsystem.shutdown().await;

    // 3. Pure local-only app-server enforces local-host identity against mismatched turn user.
    let local_dir = tempfile::tempdir().expect("local tempdir");
    let local_sock = local_dir.path().join("run").join("local-acct-guard.sock");
    let local_barrier = local_dir.path().join("barrier");
    let local_log = local_dir.path().join("events.jsonl");
    std::fs::create_dir_all(&local_barrier).expect("local barrier dir");
    let local_clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let local_ids = Arc::new(SequentialIdGenerator::new(1));
    let mut local_cfg = AppServerAssemblyConfig::new(
        local_dir.path().to_path_buf(),
        "host-local-guard".to_string(),
        None,
        Arc::clone(&local_clock) as Arc<dyn lody_ports::ClockPort>,
        Arc::clone(&local_ids) as Arc<dyn lody_ports::IdGeneratorPort>,
    );
    local_cfg.initial_agent_subsystem_enabled = true;
    local_cfg.daemon_config.use_storage_lease = false;
    let local_state = build_assembled_server_state(local_cfg)
        .await
        .expect("build local assembled server");
    let local_server =
        start_uds_server(&local_sock, Arc::clone(&local_state)).expect("start local app server");
    let local_runtime = local_state
        .agent_subsystem
        .active_runtime()
        .expect("local runtime active");
    let lws = WorkspaceId("local".to_string());
    let lsid = SessionId("sess-local-mismatch".to_string());
    let ltid = TurnId("turn-local-mismatch".to_string());
    local_runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: Some(UserId("other-local-user".to_string())),
            },
            AppCommand::CreateSession {
                workspace_id: lws.clone(),
                session_id: lsid.clone(),
                turn_id: ltid.clone(),
                local_project_id: None,
                base_branch: None,
                new_branch: None,
                use_worktree: false,
                adapter_id: "custom".to_string(),
                custom_acp: Some(CustomCommandSpec {
                    command: acp_bin,
                    args: vec![local_log.to_string_lossy().into_owned()],
                }),
                mcp_server_ids: Vec::new(),
                prompt: format!("[SCRIPTED:HOLD:{}]", local_barrier.display()),
                title: None,
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("create mismatched local session");
    let local_entered = local_barrier.join("entered");
    tokio::time::timeout(Duration::from_secs(10), async {
        while !local_entered.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("local scripted ACP did not enter HOLD");

    let mut local_host = RawPipeClient::connect(&local_sock).await;
    pipe_handshake(
        &mut local_host,
        ClientRole::DesktopHost,
        "host-local-guard",
        None,
        "desktop-local-guard",
    )
    .await;
    local_host
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_RUNNER_MINT_TOKEN,
            Some(
                serde_json::to_value(RunnerMintTokenParams {
                    workspace_id: Some(lws.0.clone()),
                    session_id: Some(lsid.0.clone()),
                    turn_id: Some(ltid.0.clone()),
                    ttl_ms: Some(60_000),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let local_minted: JsonRpcResponse =
        serde_json::from_value(local_host.recv_text_json().await).expect("local mint resp");
    let local_parsed: RunnerMintTokenResult =
        serde_json::from_value(local_minted.result.expect("local mint")).expect("decode");
    let mut local_runner = RawPipeClient::connect(&local_sock).await;
    pipe_handshake(
        &mut local_runner,
        ClientRole::AgentRunner,
        &local_parsed.runner_token,
        local_parsed.invocation_token.as_deref(),
        "runner-local-mismatch",
    )
    .await;
    local_runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(9104),
            "session/call-tool",
            Some(
                serde_json::to_value(SessionCallToolParams {
                    workspace_id: lws.0.clone(),
                    session_id: lsid.0.clone(),
                    turn_id: Some(ltid.0.clone()),
                    tool_name: "lody_report_preview_candidate".to_string(),
                    arguments: json!({
                        "targetUrl": "http://127.0.0.1:4321",
                        "label": "must-not-run-local-mismatch"
                    }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let local_err: JsonRpcResponse =
        serde_json::from_value(local_runner.recv_text_json().await).expect("local err resp");
    assert_eq!(
        local_err.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN),
        "local app-server mismatch must be forbidden: {:?}",
        local_err.error
    );
    let AppResponse::PreviewCandidatesListed { candidates } = local_runtime
        .query_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: None,
                account_id: None,
            },
            AppQuery::ListPreviewCandidates { workspace_id: lws },
        )
        .await
        .expect("list local preview candidates")
    else {
        panic!("expected PreviewCandidatesListed");
    };
    assert!(candidates.is_empty());

    std::fs::write(local_barrier.join("release"), "done").expect("release local");
    local_server.shutdown().await;
    local_state.agent_subsystem.shutdown().await;
}
