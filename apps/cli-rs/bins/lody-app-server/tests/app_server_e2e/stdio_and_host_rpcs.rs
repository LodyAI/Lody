#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![forbid(unsafe_code)]

use super::*;

#[tokio::test]
async fn stdio_ndjson_duplex_and_binary_subprocess_roundtrip() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (state, _clock) = test_server_state(dir.path(), "host-stdio-sec", Some("runner-stdio-tok"));

    // 1. In-process duplex NDJSON roundtrip covering 3-step handshake + RPC.
    let (client_io, server_io) = tokio::io::duplex(16 * 1024);
    let (srv_read, srv_write) = tokio::io::split(server_io);
    let srv_task = tokio::spawn(async move {
        serve_ndjson_stream(srv_read, srv_write, state, "stdio-1".to_string()).await
    });

    let (cli_read, mut cli_write) = tokio::io::split(client_io);
    let mut lines = TokioBufReader::new(cli_read).lines();

    let init_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::DesktopHost,
                token: "host-stdio-sec".to_string(),
                client_instance_id: "stdio-host".to_string(),
                invocation_token: None,
                capabilities: vec![],
                client_name: None,
                client_version: None,
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("ser"),
        ),
    ))
    .expect("ser");
    cli_write
        .write_all(format!("{init_line}\n").as_bytes())
        .await
        .expect("write init");
    cli_write.flush().await.expect("flush");

    let init_reply_line = lines.next_line().await.expect("read").expect("line");
    let init_reply: JsonRpcResponse = serde_json::from_str(&init_reply_line).expect("parse");
    assert!(init_reply.error.is_none());

    let done_line = serde_json::to_string(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(json!({})),
    ))
    .expect("ser");
    cli_write
        .write_all(format!("{done_line}\n").as_bytes())
        .await
        .expect("write initialized");
    cli_write.flush().await.expect("flush");

    let status_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .expect("ser");
    cli_write
        .write_all(format!("{status_line}\n").as_bytes())
        .await
        .expect("write status");
    cli_write.flush().await.expect("flush");

    let status_reply_line = lines.next_line().await.expect("read").expect("line");
    let status_reply: JsonRpcResponse = serde_json::from_str(&status_reply_line).expect("parse");
    assert!(status_reply.error.is_none());

    cli_write.shutdown().await.expect("shutdown write");
    drop(cli_write);
    drop(lines);
    srv_task.await.expect("srv task").expect("srv ok");

    // 2. Real subprocess test: `lody-app-server serve --listen stdio://`.
    let bin = env!("CARGO_BIN_EXE_lody-app-server");
    let mut child = Command::new(bin)
        .args(["serve", "--listen", "stdio://", "--data-dir"])
        .arg(dir.path())
        .env("LODY_APP_SERVER_RUNNER_TOKEN", "cli-runner-tok")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn lody-app-server --listen stdio://");

    let mut stdin = child.stdin.take().expect("stdin");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));

    let child_init = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::AgentRunner,
                token: "cli-runner-tok".to_string(),
                client_instance_id: "subproc-runner".to_string(),
                invocation_token: None,
                capabilities: vec![],
                client_name: None,
                client_version: None,
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("ser"),
        ),
    ))
    .expect("ser");
    writeln!(stdin, "{child_init}").expect("write init");
    stdin.flush().expect("flush");

    let mut buf = String::new();
    stdout.read_line(&mut buf).expect("read init resp");
    let resp: JsonRpcResponse = serde_json::from_str(buf.trim()).expect("parse child init");
    assert!(resp.error.is_none(), "child init error: {:?}", resp.error);

    let child_done = serde_json::to_string(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(json!({})),
    ))
    .expect("ser");
    writeln!(stdin, "{child_done}").expect("write done");

    let child_mcp = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_MCP_LIST_TOOLS,
        Some(json!({})),
    ))
    .expect("ser");
    writeln!(stdin, "{child_mcp}").expect("write mcp/list-tools");
    stdin.flush().expect("flush");

    buf.clear();
    stdout.read_line(&mut buf).expect("read mcp resp");
    let mcp_resp: JsonRpcResponse = serde_json::from_str(buf.trim()).expect("parse mcp resp");
    assert!(mcp_resp.error.is_none());
    let tools = mcp_resp.result.expect("mcp result")["tools"]
        .as_array()
        .expect("mcp tools array")
        .clone();
    let manage = tools
        .iter()
        .find(|t| t["name"] == "lody_session_manage")
        .expect("lody_session_manage advertised");
    assert!(
        manage["description"]
            .as_str()
            .unwrap_or_default()
            .contains("settle (only on explicit user request)"),
        "app-server mcp/list-tools must gate settle on explicit user request"
    );

    drop(stdin);
    let status = child.wait().expect("wait child");
    assert!(status.success(), "stdio server exited with {status}");
}

#[tokio::test]
async fn reverse_rpc_timeout_and_host_secret_stdin_uds_subprocess() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("timeout.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(100));
    let state = build_default_server_state(
        dir.path().to_path_buf(),
        "host-timeout-sec".to_string(),
        None,
        clock,
        ids,
        Duration::from_millis(80),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-timeout-sec",
        None,
        "silent-host",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .await;
    let status_to: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("status_to");
    assert!(status_to.error.is_none());

    // Host intentionally never replies -> reverse RPC times out cleanly.
    let bridge = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));
    let err = bridge
        .auth_token(HostAuthTokenParams {
            server_id: "lody-cloud".to_string(),
            force_refresh: true,
            ..Default::default()
        })
        .await
        .expect_err("expected reverse RPC timeout");
    assert_eq!(err.kind, PortErrorKind::Timeout);
    server.shutdown().await;

    // Subprocess `--host-secret-stdin` + raw UDS handshake + `app-server.json` (`0600`).
    let subproc_sock = dir.path().join("run").join("subproc.sock");
    let bin = env!("CARGO_BIN_EXE_lody-app-server");
    let mut child = Command::new(bin)
        .args([
            "serve",
            "--listen",
            &format!("unix://{}", subproc_sock.display()),
            "--data-dir",
        ])
        .arg(dir.path())
        .arg("--host-secret-stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn lody-app-server --host-secret-stdin");

    let mut stdin = child.stdin.take().expect("stdin");
    writeln!(stdin, "stdin-secret-42").expect("write host_secret");
    stdin.flush().expect("flush");
    drop(stdin);

    let meta_path = AppServerEndpointMetadata::file_path(dir.path());
    let mut connected = None;
    for _ in 0..250 {
        if let Ok(Some(exit_status)) = child.try_wait() {
            let mut stderr_buf = String::new();
            if let Some(mut err_pipe) = child.stderr.take() {
                use std::io::Read;
                if let Err(err) = err_pipe.read_to_string(&mut stderr_buf) {
                    stderr_buf = format!("(failed reading stderr: {err})");
                }
            }
            panic!("lody-app-server exited early ({exit_status}): {stderr_buf}");
        }
        if subproc_sock.exists()
            && meta_path.exists()
            && let Ok(stream) = UnixStream::connect(&subproc_sock).await
        {
            connected = Some(stream);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let stream = connected.expect("connect to --host-secret-stdin UDS socket");
    let mut client = RawPipeClient {
        stream,
        buf: Vec::with_capacity(8192),
        reassembler: WireFrameReassembler::new(),
        next_seq: 0,
        last_ack: 0,
    };
    let init = pipe_handshake(
        &mut client,
        ClientRole::DesktopHost,
        "stdin-secret-42",
        None,
        "electron-stdin",
    )
    .await;
    assert_eq!(init.role, ClientRole::DesktopHost);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta_mode = fs::metadata(&meta_path)
            .expect("stat app-server.json")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(meta_mode, 0o600);
    }
    let meta_json = fs::read_to_string(&meta_path).expect("read app-server.json");
    assert!(!meta_json.contains("stdin-secret-42"));
    let daemon_meta_path = dir.path().join("run").join("daemon.json");
    assert!(daemon_meta_path.exists());
    let daemon_meta_json = fs::read_to_string(&daemon_meta_path).expect("read daemon.json");
    assert!(!daemon_meta_json.contains("stdin-secret-42"));

    child.kill().expect("kill child");
    child.wait().expect("wait child");
}

#[tokio::test]
async fn c04_draining_phase_rejects_new_requests_with_busy_and_allows_diagnostics() {
    use lody_app_protocol::METHOD_DAEMON_DEBUG_SNAPSHOT;

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("c04.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-c04", None);
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start uds");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-c04",
        None,
        "desktop-c04",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_UI_MINT_TOKEN,
        Some(
            serde_json::to_value(UiMintTokenParams {
                window_label: Some("main".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let ui_mint: UiMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("mint result"),
    )
    .expect("decode");

    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &ui_mint.ui_token,
        None,
        "ui-c04",
    )
    .await;

    // Enter Draining with a generous timer budget (do not drive to Stopped yet).
    assert!(state.shutdown.begin_draining(
        Duration::from_secs(10),
        ServerShutdownParams {
            reason: ServerShutdownReason::UserExit,
            force: false,
            drain_timeout_ms: Some(10_000),
        },
        None,
    ));

    // Non-diagnostic RPC during Draining must fail fast with retryable BUSY (-32001).
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(10),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::E2ee {
                    action: "desktop_status".to_string(),
                    workspace_id: WorkspaceId("ws-1".to_string()),
                    payload: json!({}),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let ui_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("ui resp");
    assert_eq!(
        ui_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::BUSY),
        "C-04: non-diagnostic request during Draining must return BUSY"
    );

    // Read-only diagnostics and idempotent server/shutdown remain permitted during Draining.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(11),
        METHOD_DAEMON_DEBUG_SNAPSHOT,
        Some(json!({})),
    ))
    .await;
    let diag_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("diag resp");
    assert!(
        diag_resp.error.is_none(),
        "C-04: daemon/debug-snapshot must remain allowed during Draining: {:?}",
        diag_resp.error
    );

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(12),
        METHOD_SERVER_SHUTDOWN,
        Some(json!({ "reason": "user_exit", "force": false })),
    ))
    .await;
    let second_shut: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("second shut");
    let shut_res: ServerShutdownResult =
        serde_json::from_value(second_shut.result.expect("shut result")).expect("decode shut");
    assert_eq!(shut_res.disposition, ServerShutdownDisposition::Ack);

    state.shutdown.advance_to_stopped();
    server.shutdown().await;
}

#[tokio::test]
async fn c09_stdio_stream_exits_cleanly_on_shutdown_even_with_blocked_handler() {
    use async_trait::async_trait;
    use lody_app_server::ports::AgentRunnerPort;

    struct BlockingAgentPort {
        inner: StubAgentRunnerPort,
        entered_tx: tokio::sync::watch::Sender<bool>,
    }

    #[async_trait]
    impl AgentRunnerPort for BlockingAgentPort {
        async fn machine_rpc(
            &self,
            params: MachineRpcParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::MachineRpcResult> {
            self.inner.machine_rpc(params, scope).await
        }
        async fn mcp_list_tools(
            &self,
            params: McpListToolsParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpListToolsResult> {
            self.inner.mcp_list_tools(params).await
        }
        async fn mcp_call_tool(
            &self,
            _params: McpCallToolParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpCallToolResult> {
            self.entered_tx.send_replace(true);
            std::future::pending().await
        }
        async fn session_call_tool(
            &self,
            params: SessionCallToolParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::SessionCallToolResult> {
            self.inner.session_call_tool(params, scope).await
        }
        async fn file_resolve_local(
            &self,
            params: FileResolveLocalParams,
        ) -> lody_ports::PortResult<lody_app_protocol::FileResolveLocalResult> {
            self.inner.file_resolve_local(params).await
        }
        async fn preview_endpoint_report(
            &self,
            params: PreviewEndpointReportParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointReportResult> {
            self.inner.preview_endpoint_report(params).await
        }
        async fn preview_endpoint_status(
            &self,
            params: PreviewEndpointStatusParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointStatusResult> {
            self.inner.preview_endpoint_status(params).await
        }
        async fn preview_endpoint_revoke(
            &self,
            params: PreviewEndpointRevokeParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointRevokeResult> {
            self.inner.preview_endpoint_revoke(params).await
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(
        Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
    ));
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(BlockingAgentPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
            entered_tx,
        }),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-c09".to_string(),
        None,
        ports,
        Duration::from_millis(200),
    )
    .expect("build state");

    // Mint a runner token so AgentRunner can reach mcp/call-tool.
    let (runner_token, _, _) = state.tokens.mint_runner_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        Some(60_000),
    );

    let (client_io, server_io) = tokio::io::duplex(16 * 1024);
    let (srv_read, srv_write) = tokio::io::split(server_io);
    let srv_state = Arc::clone(&state);
    let srv_task = tokio::spawn(async move {
        serve_ndjson_stream(srv_read, srv_write, srv_state, "stdio-c09".to_string()).await
    });

    let (cli_read, mut cli_write) = tokio::io::split(client_io);
    let mut lines = TokioBufReader::new(cli_read).lines();

    let init_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::AgentRunner,
                token: runner_token,
                client_instance_id: "runner-c09".to_string(),
                invocation_token: None,
                capabilities: Vec::new(),
                client_name: None,
                client_version: None,
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("ser init"),
        ),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{init_line}\n").as_bytes())
        .await
        .expect("write init");
    let _ = lines.next_line().await.expect("init reply");

    let initialized_line = serde_json::to_string(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(
                APP_PROTOCOL_VERSION,
                ClientRole::AgentRunner,
            ))
            .expect("ser note"),
        ),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{initialized_line}\n").as_bytes())
        .await
        .expect("write initialized");

    // Send a request whose handler hangs forever in mcp_call_tool().
    let hang_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_MCP_CALL_TOOL,
        Some(json!({ "toolName": "block" })),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{hang_line}\n").as_bytes())
        .await
        .expect("write hang");

    // Wait until handler is actively blocked inside BlockingAgentPort::mcp_call_tool().
    tokio::time::timeout(
        Duration::from_secs(2),
        entered_rx.wait_for(|entered| *entered),
    )
    .await
    .expect("handler wait timeout")
    .expect("handler must enter mcp_call_tool()");

    // Trigger Stopped without closing stdin/client_io: serve_ndjson_stream must exit promptly!
    state.shutdown.advance_to_stopped();
    tokio::time::timeout(Duration::from_secs(1), srv_task)
        .await
        .expect("C-09: serve_ndjson_stream must exit when shutdown reaches Stopped")
        .expect("srv join")
        .expect("srv ok");
}

#[tokio::test]
async fn a2_2_stdio_ndjson_reassembles_over_64kib_and_150kib_rpc_json_responses() {
    use async_trait::async_trait;
    use lody_app_server::ports::AgentRunnerPort;

    struct LargePayloadAgentPort {
        inner: StubAgentRunnerPort,
        blob_bytes: usize,
    }

    #[async_trait]
    impl AgentRunnerPort for LargePayloadAgentPort {
        async fn machine_rpc(
            &self,
            params: MachineRpcParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::MachineRpcResult> {
            self.inner.machine_rpc(params, scope).await
        }
        async fn mcp_list_tools(
            &self,
            params: McpListToolsParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpListToolsResult> {
            self.inner.mcp_list_tools(params).await
        }
        async fn mcp_call_tool(
            &self,
            _params: McpCallToolParams,
        ) -> lody_ports::PortResult<lody_app_protocol::McpCallToolResult> {
            Ok(lody_app_protocol::McpCallToolResult {
                is_error: false,
                content: json!({
                    "ok": true,
                    "blob": "z".repeat(self.blob_bytes),
                }),
            })
        }
        async fn session_call_tool(
            &self,
            params: SessionCallToolParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> lody_ports::PortResult<lody_app_protocol::SessionCallToolResult> {
            self.inner.session_call_tool(params, scope).await
        }
        async fn file_resolve_local(
            &self,
            params: FileResolveLocalParams,
        ) -> lody_ports::PortResult<lody_app_protocol::FileResolveLocalResult> {
            self.inner.file_resolve_local(params).await
        }
        async fn preview_endpoint_report(
            &self,
            params: PreviewEndpointReportParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointReportResult> {
            self.inner.preview_endpoint_report(params).await
        }
        async fn preview_endpoint_status(
            &self,
            params: PreviewEndpointStatusParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointStatusResult> {
            self.inner.preview_endpoint_status(params).await
        }
        async fn preview_endpoint_revoke(
            &self,
            params: PreviewEndpointRevokeParams,
        ) -> lody_ports::PortResult<lody_app_protocol::PreviewEndpointRevokeResult> {
            self.inner.preview_endpoint_revoke(params).await
        }
    }

    const BLOB_BYTES: usize = 150 * 1024;
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(
        Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
    ));
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(LargePayloadAgentPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
            blob_bytes: BLOB_BYTES,
        }),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-a2-2".to_string(),
        None,
        ports,
        Duration::from_millis(200),
    )
    .expect("build state");

    let (runner_token, _, _) = state.tokens.mint_runner_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        Some(60_000),
    );

    let (client_io, server_io) = tokio::io::duplex(256 * 1024);
    let (srv_read, srv_write) = tokio::io::split(server_io);
    let srv_state = Arc::clone(&state);
    let srv_task = tokio::spawn(async move {
        serve_ndjson_stream(srv_read, srv_write, srv_state, "stdio-a2-2".to_string()).await
    });

    let (cli_read, mut cli_write) = tokio::io::split(client_io);
    let mut lines = TokioBufReader::new(cli_read).lines();

    let init_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::AgentRunner,
                token: runner_token,
                client_instance_id: "runner-a2-2".to_string(),
                invocation_token: None,
                capabilities: Vec::new(),
                client_name: None,
                client_version: None,
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("ser init"),
        ),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{init_line}\n").as_bytes())
        .await
        .expect("write init");
    cli_write.flush().await.expect("flush init");
    let _ = lines.next_line().await.expect("init reply").expect("line");

    let initialized_line = serde_json::to_string(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(
                APP_PROTOCOL_VERSION,
                ClientRole::AgentRunner,
            ))
            .expect("ser note"),
        ),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{initialized_line}\n").as_bytes())
        .await
        .expect("write initialized");
    cli_write.flush().await.expect("flush initialized");

    let exec_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_MCP_CALL_TOOL,
        Some(json!({ "toolName": "large" })),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{exec_line}\n").as_bytes())
        .await
        .expect("write exec");
    cli_write.flush().await.expect("flush exec");

    let large_reply_line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
        .await
        .expect("timeout waiting for >150 KiB NDJSON reply")
        .expect("read large line")
        .expect("some large line");
    assert!(
        large_reply_line.len() > BLOB_BYTES,
        "expected single reassembled NDJSON line > {} bytes, got {}",
        BLOB_BYTES,
        large_reply_line.len()
    );
    let large_reply: JsonRpcResponse =
        serde_json::from_str(&large_reply_line).expect("parse complete >150 KiB NDJSON line");
    assert_eq!(large_reply.id, RequestId::Number(2));
    assert!(large_reply.error.is_none());
    let result: lody_app_protocol::McpCallToolResult =
        serde_json::from_value(large_reply.result.expect("result"))
            .expect("parse McpCallToolResult");
    assert_eq!(
        result.content["blob"].as_str().map(str::len),
        Some(BLOB_BYTES)
    );

    // Verify a follow-up request arrives cleanly on the very next NDJSON line (no leftover fragments).
    let list_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_MCP_LIST_TOOLS,
        Some(json!({})),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{list_line}\n").as_bytes())
        .await
        .expect("write list");
    cli_write.flush().await.expect("flush list");

    let list_reply_line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
        .await
        .expect("timeout waiting for list reply")
        .expect("read list")
        .expect("some list");
    let list_reply: JsonRpcResponse =
        serde_json::from_str(&list_reply_line).expect("parse follow-up list response");
    assert_eq!(list_reply.id, RequestId::Number(3));
    assert!(
        list_reply.error.is_none(),
        "unexpected error: {:?}",
        list_reply.error
    );

    cli_write.shutdown().await.expect("shutdown write");
    drop(cli_write);
    drop(lines);
    srv_task.await.expect("srv join").expect("srv ok");
}

#[tokio::test]
async fn recovery_file_dialog_waits_without_fixed_timeout_and_does_not_block_other_host_calls() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("dialog-timeout.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(200));
    // Very short reverse_rpc_timeout so any ordinary host call expires immediately.
    let state = build_default_server_state(
        dir.path().to_path_buf(),
        "host-dialog-sec".to_string(),
        None,
        clock,
        ids,
        Duration::from_millis(60),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-dialog-sec",
        None,
        "dialog-host",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .await;
    let status_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("status_resp");
    assert!(status_resp.error.is_none());

    let dialog_seen = Arc::new(tokio::sync::Notify::new());
    let release_dialog = Arc::new(tokio::sync::Notify::new());
    let dialog_seen_bg = Arc::clone(&dialog_seen);
    let release_dialog_bg = Arc::clone(&release_dialog);
    let (auth_release_tx, mut auth_release_rx) = tokio::sync::mpsc::unbounded_channel::<()>();

    // Simulated DesktopHost loop:
    // - holds `host/recovery-file-dialog` open until `release_dialog` is notified;
    // - answers `host/auth-token` with `forceRefresh=false` immediately even while the dialog is open;
    // - intentionally withholds `host/auth-token` with `forceRefresh=true` so ordinary reverse RPC timeout is exercised.
    let host_task = tokio::spawn(async move {
        let mut held_dialog_id: Option<RequestId> = None;
        loop {
            tokio::select! {
                _ = release_dialog_bg.notified(), if held_dialog_id.is_some() => {
                    let id = held_dialog_id.take().expect("held dialog id");
                    host.send_json(&JsonRpcResponse::ok(
                        id,
                        json!({ "canceled": false, "filePath": "/tmp/chosen.lodyrecovery" }),
                    ))
                    .await;
                    break;
                }
                _ = auth_release_rx.recv() => {}
                msg = host.recv_text_json() => {
                    let req: JsonRpcRequest = serde_json::from_value(msg).expect("host reverse request");
                    match req.method.as_str() {
                        lody_app_protocol::METHOD_HOST_RECOVERY_FILE_DIALOG => {
                            held_dialog_id = Some(req.id);
                            dialog_seen_bg.notify_one();
                        }
                        lody_app_protocol::METHOD_HOST_AUTH_TOKEN => {
                            let force = req
                                .params
                                .as_ref()
                                .and_then(|p| p.get("forceRefresh"))
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            if !force {
                                host.send_json(&JsonRpcResponse::ok(
                                    req.id,
                                    json!({ "token": "live-token-while-dialog-open" }),
                                ))
                                .await;
                            }
                        }
                        other => panic!("unexpected reverse method {other}"),
                    }
                }
            }
        }
        host
    });

    let bridge = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));
    let dialog_bridge = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));
    let dialog_fut = tokio::spawn(async move {
        dialog_bridge
            .recovery_file_dialog(lody_app_protocol::HostRecoveryFileDialogParams {
                mode: "save".to_string(),
                default_path: Some("lody-recovery.lodyrecovery".to_string()),
            })
            .await
    });

    // Wait until DesktopHost has actually received and is holding the dialog open.
    dialog_seen.notified().await;

    // 1. Another host request (`host/auth-token`) is answered immediately while the dialog is open.
    let token_res = bridge
        .auth_token(HostAuthTokenParams {
            server_id: "lody-cloud".to_string(),
            force_refresh: false,
            ..Default::default()
        })
        .await
        .expect("auth-token must succeed while file dialog is open");
    assert_eq!(
        token_res.token.as_deref(),
        Some("live-token-while-dialog-open")
    );

    // 2. An ordinary host call that is withheld still times out at `reverse_rpc_timeout` (60 ms).
    //    This also deterministically advances wall time past `reverse_rpc_timeout` without sleeping.
    let ordinary_err = bridge
        .auth_token(HostAuthTokenParams {
            server_id: "lody-cloud".to_string(),
            force_refresh: true,
            ..Default::default()
        })
        .await
        .expect_err("ordinary host call must still time out");
    assert_eq!(ordinary_err.kind, PortErrorKind::Timeout);

    // 3. Releasing the dialog AFTER `reverse_rpc_timeout` has elapsed must still complete cleanly.
    drop(auth_release_tx);
    release_dialog.notify_one();
    let dialog_res = dialog_fut
        .await
        .expect("dialog join")
        .expect("recovery file dialog must not time out at reverse_rpc_timeout");
    assert!(!dialog_res.canceled);
    assert_eq!(
        dialog_res.file_path.as_deref(),
        Some("/tmp/chosen.lodyrecovery")
    );

    let _host = host_task.await.expect("host task join");
    server.shutdown().await;
}

#[tokio::test]
async fn passkey_assert_waits_without_fixed_timeout_while_availability_probe_times_out() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("passkey-timeout.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(300));
    let state = build_default_server_state(
        dir.path().to_path_buf(),
        "host-passkey-sec".to_string(),
        None,
        clock,
        ids,
        Duration::from_millis(60),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-passkey-sec",
        None,
        "passkey-host",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .await;
    let status_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("status_resp");
    assert!(status_resp.error.is_none());

    let prompt_seen = Arc::new(tokio::sync::Notify::new());
    let release_prompt = Arc::new(tokio::sync::Notify::new());
    let prompt_seen_bg = Arc::clone(&prompt_seen);
    let release_prompt_bg = Arc::clone(&release_prompt);

    let host_task = tokio::spawn(async move {
        let mut held_prompt_id: Option<RequestId> = None;
        loop {
            tokio::select! {
                _ = release_prompt_bg.notified(), if held_prompt_id.is_some() => {
                    let id = held_prompt_id.take().expect("held prompt id");
                    host.send_json(&JsonRpcResponse::ok(
                        id,
                        json!({
                            "assertionB64": "",
                            "credentialIdB64": "AQID",
                            "prfOutputB64": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
                        }),
                    ))
                    .await;
                    break;
                }
                msg = host.recv_text_json() => {
                    let req: JsonRpcRequest = serde_json::from_value(msg).expect("host reverse request");
                    assert_eq!(req.method, lody_app_protocol::METHOD_HOST_PASSKEY_ASSERT);
                    let mode = req
                        .params
                        .as_ref()
                        .and_then(|p| p.get("mode"))
                        .and_then(Value::as_str)
                        .unwrap_or("authenticate");
                    if mode == "authenticate" {
                        held_prompt_id = Some(req.id);
                        prompt_seen_bg.notify_one();
                    }
                    // Intentionally withhold `mode: "available"` so the 60ms probe timeout triggers.
                }
            }
        }
        host
    });

    let prompt_bridge = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));
    let probe_bridge = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));
    let prompt_fut = tokio::spawn(async move {
        prompt_bridge
            .passkey_assert(lody_app_protocol::HostPasskeyAssertParams {
                mode: Some("authenticate".to_string()),
                rp_id: "lody.ai".to_string(),
                ..Default::default()
            })
            .await
    });

    prompt_seen.notified().await;

    // Non-interactive `mode: "available"` still obeys reverse_rpc_timeout (60ms) and advances wall time past it.
    let probe_err = probe_bridge
        .passkey_assert(lody_app_protocol::HostPasskeyAssertParams {
            mode: Some("available".to_string()),
            ..Default::default()
        })
        .await
        .expect_err("availability probe must still time out");
    assert_eq!(probe_err.kind, PortErrorKind::Timeout);

    // Interactive prompt released after reverse_rpc_timeout still completes cleanly.
    release_prompt.notify_one();
    let prompt_res = prompt_fut
        .await
        .expect("prompt join")
        .expect("interactive passkey prompt must not time out at reverse_rpc_timeout");
    assert_eq!(prompt_res.credential_id_b64.as_deref(), Some("AQID"));

    let _host = host_task.await.expect("host task join");
    server.shutdown().await;
}
