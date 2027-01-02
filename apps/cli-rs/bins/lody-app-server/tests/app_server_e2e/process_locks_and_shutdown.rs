#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![forbid(unsafe_code)]

use super::*;

#[test]
fn cli_version_and_short_v_exit_zero_without_side_effects() {
    let bin = env!("CARGO_BIN_EXE_lody-app-server");
    let root = tempfile::tempdir().expect("tempdir");
    let unused_data_dir = root.path().join("never-created-data-dir");

    for flag in ["--version", "-V"] {
        let out = Command::new(bin)
            .arg(flag)
            .env("HOME", root.path())
            .env("LODY_DATA_DIR", &unused_data_dir)
            .output()
            .expect("spawn lody-app-server --version");
        assert!(
            out.status.success(),
            "{flag} exited with {:?}, stderr={}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
        assert!(
            stdout.contains("lody-app-server") && stdout.contains(APP_SERVER_VERSION),
            "unexpected {flag} output: {stdout:?}"
        );
        assert!(
            !unused_data_dir.exists(),
            "{flag} must have zero startup side effects"
        );
    }
}

#[tokio::test]
async fn server_shutdown_role_isolation_busy_reject_force_and_clean_exit_e2e() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("shutdown-e2e.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-sec-shutdown", Some("runner-tok"));
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-sec-shutdown",
        None,
        "desktop-host-1",
    )
    .await;

    // 1. Verify canonical daemon/status returns active_agent_turns, server_version, protocol_version.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(10),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .await;
    let status_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("daemon/status resp");
    let status: DaemonStatusResult =
        serde_json::from_value(status_resp.result.expect("status result")).expect("decode status");
    assert_eq!(status.active_agent_turns, 0);
    assert_eq!(status.server_version, APP_SERVER_VERSION);
    assert_eq!(status.protocol_version, APP_PROTOCOL_VERSION);

    // Deleted aliases (`daemon.status`, `server.shutdown`) are rejected fail-closed by allowlist.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1001),
        "daemon.status",
        Some(json!({})),
    ))
    .await;
    let alias_reject: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("alias reject");
    assert_eq!(
        alias_reject.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN)
    );

    // Mint ui_token so UiClient can connect.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(11),
        METHOD_UI_MINT_TOKEN,
        Some(serde_json::to_value(UiMintTokenParams::default()).expect("ser")),
    ))
    .await;
    let minted_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("mint resp");
    let minted: UiMintTokenResult =
        serde_json::from_value(minted_resp.result.expect("mint result")).expect("decode mint");

    // 2. UiClient and AgentRunner MUST fail closed with FORBIDDEN on server/shutdown.
    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "ui-1",
    )
    .await;
    for method in [METHOD_SERVER_SHUTDOWN] {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(101),
            method,
            Some(
                serde_json::to_value(ServerShutdownParams {
                    reason: ServerShutdownReason::UserExit,
                    force: true,
                    drain_timeout_ms: None,
                })
                .expect("ser"),
            ),
        ))
        .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ui.recv_text_json().await).expect("ui reject");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "UiClient calling {method} must be rejected"
        );
    }

    let mut runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut runner,
        ClientRole::AgentRunner,
        "runner-tok",
        None,
        "runner-1",
    )
    .await;
    for method in [METHOD_SERVER_SHUTDOWN] {
        runner
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(201),
                method,
                Some(
                    serde_json::to_value(ServerShutdownParams {
                        reason: ServerShutdownReason::HostRestart,
                        force: true,
                        drain_timeout_ms: None,
                    })
                    .expect("ser"),
                ),
            ))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("runner reject");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "AgentRunner calling {method} must be rejected"
        );
    }

    // 3. When active_agent_turns > 0 and force != true, server/shutdown returns structured Busy without killing agents.
    state.agent_subsystem.set_test_active_agent_turns(2);
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(12),
        METHOD_SERVER_SHUTDOWN,
        Some(json!({ "reason": "upgrade_handoff" })),
    ))
    .await;
    let busy_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("busy resp");
    let busy: ServerShutdownResult =
        serde_json::from_value(busy_resp.result.expect("busy result")).expect("decode busy");
    assert_eq!(busy.disposition, ServerShutdownDisposition::Busy);
    assert!(!busy.accepted);
    assert!(!busy.shutting_down);
    assert_eq!(busy.active_agent_turns, 2);
    assert!(
        state.agent_subsystem.is_enabled(),
        "busy rejection must not disable or kill running agents"
    );

    // Server still responds normally after busy rejection.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(13),
        METHOD_DAEMON_STATUS,
        Some(json!({})),
    ))
    .await;
    let still_alive: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("still alive");
    let alive_status: DaemonStatusResult =
        serde_json::from_value(still_alive.result.expect("status")).expect("decode");
    assert_eq!(alive_status.active_agent_turns, 2);

    // 4. Clear active turns to 0 and call server/shutdown -> Ack received, listener stops accepting, socket removed.
    state.agent_subsystem.set_test_active_agent_turns(0);
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(14),
        METHOD_SERVER_SHUTDOWN,
        Some(json!({ "reason": "upgrade_handoff", "drain_timeout_ms": 2000 })),
    ))
    .await;
    let ack_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("ack resp");
    let ack: ServerShutdownResult =
        serde_json::from_value(ack_resp.result.expect("ack result")).expect("decode ack");
    assert_eq!(ack.disposition, ServerShutdownDisposition::Ack);
    assert!(ack.accepted);
    assert!(ack.shutting_down);
    assert_eq!(ack.active_agent_turns, 0);
    assert_eq!(ack.reason, ServerShutdownReason::UpgradeHandoff);

    server.wait_for_exit().await;
    assert!(
        !sock_path.exists(),
        "socket file must be removed on shutdown"
    );
    assert!(
        UnixStream::connect(&sock_path).await.is_err(),
        "new connections must be refused after shutdown"
    );

    // Lock was released cleanly -> a new instance can bind immediately.
    let restarted = start_uds_server(&sock_path, Arc::clone(&state))
        .expect("restarted server immediately takes over socket");
    restarted.shutdown().await;
}

#[tokio::test]
async fn concurrent_subprocesses_enforce_data_dir_write_lock_and_handoff_cleanly() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock1 = dir.path().join("run").join("instance-1.sock");
    let sock2 = dir.path().join("run").join("instance-2.sock");
    let bin = env!("CARGO_BIN_EXE_lody-app-server");

    let spawn_with_secret = |sock: &std::path::Path, secret: &str| {
        let mut child = Command::new(bin)
            .args([
                "serve",
                "--listen",
                &format!("unix://{}", sock.display()),
                "--data-dir",
            ])
            .arg(dir.path())
            .arg("--host-secret-stdin")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn lody-app-server");
        let mut stdin = child.stdin.take().expect("stdin");
        writeln!(stdin, "{secret}").expect("write secret");
        stdin.flush().expect("flush");
        drop(stdin);
        child
    };

    let mut child1 = spawn_with_secret(&sock1, "handoff-sec-1");
    let meta_path = AppServerEndpointMetadata::file_path(dir.path());
    let mut stream1 = None;
    for _ in 0..250 {
        if let Ok(Some(exit)) = child1.try_wait() {
            panic!("first instance exited prematurely: {exit}");
        }
        if sock1.exists()
            && meta_path.exists()
            && let Ok(s) = UnixStream::connect(&sock1).await
        {
            stream1 = Some(s);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let mut client1 = RawPipeClient {
        stream: stream1.expect("connect to instance 1"),
        buf: Vec::with_capacity(8192),
        reassembler: WireFrameReassembler::new(),
        next_seq: 0,
        last_ack: 0,
    };

    // Second instance with a DIFFERENT --listen socket on the SAME data_dir MUST fail immediately
    // with structured lock conflict diagnostics and MUST NOT overwrite app-server.json.
    let child2_out = spawn_with_secret(&sock2, "handoff-sec-2")
        .wait_with_output()
        .expect("wait conflicting instance 2");
    assert!(
        !child2_out.status.success(),
        "second concurrent instance must exit non-zero on data_dir write lock conflict"
    );
    let stderr2 = String::from_utf8_lossy(&child2_out.stderr);
    assert!(
        stderr2.contains(ERROR_CODE_LOCKED_SAME_OR_NEWER) && stderr2.contains(APP_SERVER_VERSION),
        "expected structured conflict error with version metadata, got: {stderr2}"
    );
    assert!(!sock2.exists(), "conflicting instance must not bind sock2");
    let meta_after_conflict =
        AppServerEndpointMetadata::read(dir.path()).expect("app-server.json preserved");
    assert_eq!(
        meta_after_conflict.endpoint,
        format!("unix://{}", sock1.display())
    );

    // Gracefully shut down instance 1 via DesktopHost server.shutdown.
    pipe_handshake(
        &mut client1,
        ClientRole::DesktopHost,
        "handoff-sec-1",
        None,
        "desktop-handoff-1",
    )
    .await;
    client1
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "reason": "upgrade_handoff" })),
        ))
        .await;
    let ack_resp: JsonRpcResponse =
        serde_json::from_value(client1.recv_text_json().await).expect("ack from instance 1");
    let ack: ServerShutdownResult =
        serde_json::from_value(ack_resp.result.expect("ack result")).expect("decode ack");
    assert_eq!(ack.disposition, ServerShutdownDisposition::Ack);
    assert!(ack.accepted);

    let exit1 = child1.wait().expect("wait instance 1 exit");
    assert!(
        exit1.success(),
        "instance 1 must exit 0 on server.shutdown, got {exit1}"
    );
    assert!(
        !sock1.exists() && !meta_path.exists(),
        "instance 1 must clean up socket and app-server.json"
    );

    // Instance 2 immediately takes over the same data_dir cleanly!
    let mut child2 = spawn_with_secret(&sock2, "handoff-sec-2");
    let mut stream2 = None;
    for _ in 0..250 {
        if let Ok(Some(exit)) = child2.try_wait() {
            panic!("takeover instance 2 exited prematurely: {exit}");
        }
        if sock2.exists()
            && meta_path.exists()
            && let Ok(s) = UnixStream::connect(&sock2).await
        {
            stream2 = Some(s);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let mut client2 = RawPipeClient {
        stream: stream2.expect("connect to takeover instance 2"),
        buf: Vec::with_capacity(8192),
        reassembler: WireFrameReassembler::new(),
        next_seq: 0,
        last_ack: 0,
    };
    pipe_handshake(
        &mut client2,
        ClientRole::DesktopHost,
        "handoff-sec-2",
        None,
        "desktop-handoff-2",
    )
    .await;
    client2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let status_resp: JsonRpcResponse =
        serde_json::from_value(client2.recv_text_json().await).expect("status from instance 2");
    let status2: DaemonStatusResult =
        serde_json::from_value(status_resp.result.expect("status2")).expect("decode status2");
    assert_eq!(status2.server_version, APP_SERVER_VERSION);
    assert_eq!(status2.protocol_version, APP_PROTOCOL_VERSION);

    // Cleanly shut down instance 2 via force=true as well.
    client2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(3),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "reason": "user_exit", "force": true })),
        ))
        .await;
    let ack2_resp: JsonRpcResponse =
        serde_json::from_value(client2.recv_text_json().await).expect("ack2");
    let ack2: ServerShutdownResult =
        serde_json::from_value(ack2_resp.result.expect("ack2")).expect("decode ack2");
    assert_eq!(ack2.disposition, ServerShutdownDisposition::Ack);
    let exit2 = child2.wait().expect("wait instance 2 exit");
    assert!(exit2.success(), "instance 2 must exit 0, got {exit2}");
}

#[tokio::test]
async fn wave_h2a_production_connect_in_process_e2e_and_fail_fast() {
    use lody_app_protocol::{ClientCommandDto, ClientExecuteParams};
    use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};

    // 1. Fail-fast when LoroEngineHub cannot open data_dir (e.g., regular file instead of dir).
    let file_dir = tempfile::tempdir().expect("tempdir");
    let not_a_dir = file_dir.path().join("blocked-file");
    fs::write(&not_a_dir, b"not a directory").expect("write blocker file");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let mut bad_cfg = AppServerAssemblyConfig::new(
        not_a_dir,
        "host-fail".to_string(),
        None,
        clock.clone(),
        ids.clone(),
    );
    bad_cfg.initial_agent_subsystem_enabled = false;
    bad_cfg.daemon_config.use_storage_lease = false;
    let err = build_assembled_server_state(bad_cfg)
        .await
        .err()
        .expect("missing/invalid engine dir must fail fast");
    assert_eq!(err.kind, PortErrorKind::Internal);

    // 2. Production assembly with `repo_client: None` wires real `RepoEngine::connect_in_process`.
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("prod-inproc.sock");
    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-inproc-secret".to_string(),
        None,
        clock,
        ids,
    );
    cfg.initial_agent_subsystem_enabled = false;
    cfg.daemon_config.use_storage_lease = false;
    assert!(cfg.repo_client.is_none());

    let state = build_assembled_server_state(cfg)
        .await
        .expect("production assembly must connect in-process RepoClient");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-inproc-secret",
        None,
        "desktop-inproc",
    )
    .await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_DAEMON_START,
        Some(
            serde_json::to_value(DaemonStartParams {
                workspace_id: None,
                read_only_offline: true,
                ..Default::default()
            })
            .expect("ser"),
        ),
    ))
    .await;
    let start_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("daemon/start resp");
    assert!(
        start_resp.error.is_none(),
        "daemon/start error: {:?}",
        start_resp.error
    );

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_UI_MINT_TOKEN,
        Some(json!({})),
    ))
    .await;
    let mint_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("mint resp");
    let minted: UiMintTokenResult =
        serde_json::from_value(mint_resp.result.expect("mint result")).expect("decode mint");

    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "ui-inproc",
    )
    .await;

    let ws_id = WorkspaceId("ws-inproc".to_string());
    for (action, payload) in [
        ("pin_security_mode", json!({ "mode": "plaintext" })),
        ("set_active", json!({})),
    ] {
        state
            .ports
            .client_port
            .execute(lody_client::ClientCommand::Workspace {
                action: action.to_string(),
                workspace_id: Some(ws_id.clone()),
                payload,
            })
            .await
            .expect("ws setup");
    }

    // E2EE status query exercises real LoroE2eeRuntimeEngine via narrowed UiClient desktop_status.
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(12),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::E2ee {
                    action: "desktop_status".to_string(),
                    workspace_id: ws_id.clone(),
                    payload: json!({}),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let e2ee_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("e2ee status resp");
    assert_eq!(
        e2ee_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::NOT_FOUND),
        "plaintext workspace must fail closed on desktop_status: {:?}",
        e2ee_resp.error
    );

    // Real desktopWorkspace available -> openDoc -> commitDoc roundtrip via RepoEngine::connect_in_process!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(130),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "available".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws_id.0 }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let avail_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("avail resp");
    assert!(
        avail_resp.error.is_none(),
        "available err: {:?}",
        avail_resp.error
    );

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(13),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "openDoc".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": ws_id.0,
                        "docId": "today-u1-2026-12-12",
                        "observationId": "33333333-3333-4333-8333-333333333333"
                    }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let mut initial_snap_b64: Option<String> = None;
    let mut initial_resp: Option<JsonRpcResponse> = None;
    while initial_snap_b64.is_none() || initial_resp.is_none() {
        let val = ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            if val["params"]["channel"].as_str() == Some("doc") {
                initial_snap_b64 = val["params"]["payload"]["event"]["file"]["$bytes"]
                    .as_str()
                    .map(ToOwned::to_owned);
            }
            continue;
        }
        let r: JsonRpcResponse = serde_json::from_value(val).expect("open json");
        if r.id == RequestId::Number(13) {
            if let Some(err) = r.error {
                panic!("initial openDoc failed: {err:?}");
            }
            initial_resp = Some(r);
        }
    }
    let snapshot_b64 = initial_snap_b64.expect("initial Loro snapshot from in-process RepoEngine");
    assert!(initial_resp.expect("initial open resp").error.is_none());

    // If initial doc already has Loro snapshot bytes, apply back through desktopWorkspace/commitDoc;
    // otherwise skip valid commitDoc and still verify invalid non-Loro bytes are rejected.
    if !snapshot_b64.is_empty() {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(14),
            METHOD_CLIENT_EXECUTE,
            Some(
                serde_json::to_value(ClientExecuteParams {
                    command: ClientCommandDto::Extended {
                        namespace: "desktopWorkspace".to_string(),
                        action: "commitDoc".to_string(),
                        schema_version: 1,
                        payload: json!({
                            "workspaceId": ws_id.0,
                            "docId": "today-u1-2026-12-12",
                            "updates": [{ "$bytes": snapshot_b64 }],
                        }),
                    },
                })
                .expect("ser"),
            ),
        ))
        .await;
        let upd_ack: JsonRpcResponse = loop {
            let val = ui.recv_text_json().await;
            if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
                continue;
            }
            break serde_json::from_value(val).expect("upd ack");
        };
        assert!(
            upd_ack.error.is_none(),
            "in-process commitDoc failed: {:?}",
            upd_ack.error
        );
    }

    // Invalid non-Loro bytes sent to commitDoc are rejected by real RepoEngine (not stubbed!).
    let bad_b64 = {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(b"not-valid-loro")
    };
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(15),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "commitDoc".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": ws_id.0,
                        "docId": "today-u1-2026-12-12",
                        "updates": [{ "$bytes": bad_b64 }],
                    }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let bad_ack: JsonRpcResponse = loop {
        let val = ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            continue;
        }
        break serde_json::from_value(val).expect("bad ack");
    };
    assert_eq!(
        bad_ack.error.as_ref().map(|e| e.code),
        Some(error_codes::INVALID_PARAMS),
        "real RepoEngine in-process rejects invalid Loro update bytes"
    );

    server.shutdown().await;
}

#[tokio::test]
async fn daemon_debug_snapshot_all_roles_and_redaction_e2e() {
    use lody_app_protocol::{
        DaemonDebugSnapshot, METHOD_DAEMON_DEBUG_SNAPSHOT, METHOD_INITIALIZE, METHOD_INITIALIZED,
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let sync_dir = dir.path().join("sync-logs");
    std::fs::create_dir_all(&sync_dir).expect("mkdir sync-logs");
    std::fs::write(sync_dir.join("2026-12-12-ws1.jsonl"), b"{\"ev\":1}\n").expect("write jsonl");
    std::fs::write(sync_dir.join("ws2.jsonl.zst"), b"compressed-zst").expect("write zst");
    std::fs::write(sync_dir.join("ignored.tmp"), b"skip-me").expect("write tmp");

    let sock_path = dir.path().join("run").join("diag-e2e.sock");
    let host_secret = "host-sec-diag-secret-123";
    let runner_token = "runner-tok-diag-secret-456";
    let (state, _clock) = test_server_state(dir.path(), host_secret, Some(runner_token));
    let _ = state
        .agent_subsystem
        .enable(lody_app_server::AgentSubsystemEnableParams::default(), 1)
        .await
        .expect("enable agent subsystem");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. DesktopHost epoch 1 connects, mints ui_token, and reads daemon/debug-snapshot.
    let mut host1 = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host1,
        ClientRole::DesktopHost,
        host_secret,
        None,
        "diag-host-1",
    )
    .await;

    host1
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_UI_MINT_TOKEN,
            Some(serde_json::to_value(UiMintTokenParams::default()).expect("ser")),
        ))
        .await;
    let minted_resp: JsonRpcResponse =
        serde_json::from_value(host1.recv_text_json().await).expect("mint ui");
    let minted: UiMintTokenResult =
        serde_json::from_value(minted_resp.result.expect("mint result")).expect("decode mint");

    // 2. doctor-readonly DesktopHost connects WITHOUT preempting host1, and is restricted to daemon/debug-snapshot.
    let mut doctor_host = RawPipeClient::connect(&sock_path).await;
    doctor_host
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(json!({
                "protocolVersion": APP_PROTOCOL_VERSION,
                "role": ClientRole::DesktopHost,
                "token": host_secret,
                "clientInstanceId": "lody-doctor-probe",
                "capabilities": ["raw-pipe-v1", "doctor-readonly"],
            })),
        ))
        .await;
    let doc_init_resp: JsonRpcResponse =
        serde_json::from_value(doctor_host.recv_text_json().await).expect("doc init");
    assert!(doc_init_resp.error.is_none());
    let doc_init_res: InitializeResult =
        serde_json::from_value(doc_init_resp.result.expect("doc init result")).expect("decode");
    assert_eq!(
        doc_init_res.connection_epoch, 0,
        "doctor-readonly must not claim a DesktopHost epoch"
    );
    assert_eq!(
        state.coordinator.active_epoch(),
        Some(1),
        "doctor-readonly must leave host1 active at epoch 1"
    );
    doctor_host
        .send_json(&JsonRpcNotification::new(
            METHOD_INITIALIZED,
            Some(json!({
                "protocolVersion": APP_PROTOCOL_VERSION,
                "role": ClientRole::DesktopHost,
                "clientInstanceId": "lody-doctor-probe"
            })),
        ))
        .await;

    // Mutating DesktopHost RPC on doctor-readonly fails closed with FORBIDDEN and emits diagnostic event.
    doctor_host
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_UI_MINT_TOKEN,
            Some(json!({})),
        ))
        .await;
    let doc_forbid: JsonRpcResponse =
        serde_json::from_value(doctor_host.recv_text_json().await).expect("doc forbid");
    assert_eq!(
        doc_forbid.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN)
    );

    // 3. Connect UiClient and AgentRunner.
    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "diag-ui-1",
    )
    .await;

    let mut runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut runner,
        ClientRole::AgentRunner,
        runner_token,
        None,
        "diag-runner-1",
    )
    .await;

    // 4. Preempt host1 with host2 -> active_host_epoch becomes 2 and records host_preempted event.
    let mut host2 = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host2,
        ClientRole::DesktopHost,
        host_secret,
        None,
        "diag-host-2",
    )
    .await;
    let _ = host1.recv_message().await;

    // 5. All roles (doctor-readonly DesktopHost, active DesktopHost, UiClient, AgentRunner) can query daemon/debug-snapshot.
    let mut callers: Vec<(&str, &mut RawPipeClient, RequestId)> = vec![
        ("doctor_readonly", &mut doctor_host, RequestId::Number(10)),
        ("desktop_host", &mut host2, RequestId::Number(11)),
        ("ui_client", &mut ui, RequestId::Number(12)),
        ("agent_runner", &mut runner, RequestId::Number(13)),
    ];

    for (label, client, req_id) in &mut callers {
        client
            .send_json(&JsonRpcRequest::new(
                req_id.clone(),
                METHOD_DAEMON_DEBUG_SNAPSHOT,
                Some(json!({})),
            ))
            .await;
        let resp_val = client.recv_text_json().await;
        let raw_json = resp_val.to_string();
        assert!(
            !raw_json.contains(host_secret),
            "{label} snapshot leaked host_secret"
        );
        assert!(
            !raw_json.contains(runner_token),
            "{label} snapshot leaked runner_token"
        );
        assert!(
            !raw_json.contains(&minted.ui_token),
            "{label} snapshot leaked ui_token"
        );
        let resp: JsonRpcResponse = serde_json::from_value(resp_val).expect("decode snapshot resp");
        assert!(
            resp.error.is_none(),
            "{label} daemon/debug-snapshot failed: {:?}",
            resp.error
        );
        let snap: DaemonDebugSnapshot =
            serde_json::from_value(resp.result.expect("snapshot result")).expect("decode snapshot");
        assert_eq!(snap.version, APP_SERVER_VERSION);
        assert_eq!(snap.pid, std::process::id());
        assert_eq!(snap.active_host_epoch, state.coordinator.active_epoch());
        assert_eq!(snap.active_host_epoch, Some(4));
        assert!(snap.agent_subsystem_enabled);
        assert_eq!(snap.sync_log_dir, sync_dir.display().to_string());
        assert_eq!(snap.sync_log_files.len(), 2);
        assert!(
            snap.sync_log_files
                .iter()
                .any(|f| f.name == "2026-12-12-ws1.jsonl" && f.size_bytes == 9)
        );
        assert!(
            snap.sync_log_files
                .iter()
                .any(|f| f.name == "ws2.jsonl.zst" && f.size_bytes == 14)
        );
        assert!(snap.active_connections.len() >= 4);
        assert!(
            snap.recent_events
                .iter()
                .any(|e| e.event == "host_preempted"),
            "missing host_preempted in recent_events: {:?}",
            snap.recent_events
        );
        assert!(
            snap.recent_events
                .iter()
                .any(|e| e.code == Some(error_codes::FORBIDDEN)),
            "missing forbidden RPC event in recent_events: {:?}",
            snap.recent_events
        );
    }

    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(99),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "reason": "user_exit", "force": true, "drainTimeoutMs": 150 })),
        ))
        .await;
    let ack: JsonRpcResponse =
        serde_json::from_value(host2.recv_text_json().await).expect("shutdown ack");
    assert!(ack.error.is_none());
    tokio::time::timeout(Duration::from_secs(2), server.wait_for_exit())
        .await
        .expect("server exits cleanly");
}

#[tokio::test]
async fn lody_daemon_and_app_server_mutually_exclude_same_data_dir() {
    use lody_app::{AppCommand, AppQuery, AppResponse, ApplicationService, MachineId};
    use lody_entry::{DaemonRunMetadata, LocalDaemonOptions, send_unix_http, serve_local_daemon};
    use lody_runtime::lock::DataDirLock;

    struct StubDaemonService {
        ready_tx: tokio::sync::watch::Sender<bool>,
    }

    impl ApplicationService for StubDaemonService {
        fn execute(
            &self,
            _caller: &lody_app::VerifiedPrincipal,
            _cmd: AppCommand,
        ) -> lody_ports::PortResult<AppResponse> {
            Err(lody_ports::PortError::new(
                lody_ports::PortErrorKind::Unavailable,
                "unused in lock test",
            ))
        }

        fn query(
            &self,
            _caller: &lody_app::VerifiedPrincipal,
            query: AppQuery,
        ) -> lody_ports::PortResult<AppResponse> {
            match query {
                AppQuery::MachineIdentity => {
                    self.ready_tx.send_replace(true);
                    Ok(AppResponse::MachineIdentity {
                        machine_id: MachineId("m-lock-e2e".to_string()),
                    })
                }
                _ => Err(lody_ports::PortError::new(
                    lody_ports::PortErrorKind::Unavailable,
                    "unused",
                )),
            }
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let home = tempfile::tempdir().expect("home");

    // Direction 1: lody-app-server (DataDirLock) owns data_dir -> lody daemon fails with Conflict.
    let guard = DataDirLock::acquire(dir.path(), APP_SERVER_VERSION, APP_PROTOCOL_VERSION)
        .expect("app-server acquires DataDirLock");
    let (unused_tx, _) = tokio::sync::watch::channel(false);
    let stub_svc1: Arc<dyn ApplicationService> = Arc::new(StubDaemonService {
        ready_tx: unused_tx,
    });
    let daemon_err = serve_local_daemon(
        dir.path(),
        home.path(),
        "lock-test",
        APP_SERVER_VERSION,
        false,
        stub_svc1,
        None,
        None,
        LocalDaemonOptions::default(),
    )
    .await
    .expect_err("lody daemon must fail with Conflict when DataDirLock is held");
    assert_eq!(daemon_err.kind, PortErrorKind::Conflict);
    drop(guard);

    // Direction 2: lody daemon holds data_dir -> DataDirLock & app-server subprocess fail with Conflict.
    let (ready_tx, mut ready_rx) = tokio::sync::watch::channel(false);
    let stub_svc2: Arc<dyn ApplicationService> = Arc::new(StubDaemonService { ready_tx });
    let dd = dir.path().to_path_buf();
    let hh = home.path().to_path_buf();
    let daemon_task = tokio::spawn(async move {
        serve_local_daemon(
            &dd,
            &hh,
            "lock-test",
            APP_SERVER_VERSION,
            false,
            stub_svc2,
            None,
            None,
            LocalDaemonOptions::default(),
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(2), ready_rx.wait_for(|v| *v))
        .await
        .expect("daemon acquires data_dir lock")
        .expect("watch ok");

    let lock_err = DataDirLock::acquire(dir.path(), APP_SERVER_VERSION, APP_PROTOCOL_VERSION)
        .err()
        .expect("DataDirLock must return Conflict while lody daemon owns data_dir")
        .into_port_error();
    assert_eq!(lock_err.kind, PortErrorKind::Conflict);

    // Also verify real lody-app-server subprocess fails immediately on Conflict.
    let bin = env!("CARGO_BIN_EXE_lody-app-server");
    let conflict_sock = dir.path().join("run").join("conflict.sock");
    let mut child = Command::new(bin)
        .args([
            "serve",
            "--listen",
            &format!("unix://{}", conflict_sock.display()),
            "--data-dir",
        ])
        .arg(dir.path())
        .arg("--host-secret-stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn conflicting lody-app-server");
    let mut stdin = child.stdin.take().expect("stdin");
    writeln!(stdin, "conflict-secret").expect("write secret");
    stdin.flush().expect("flush");
    drop(stdin);
    let child_out = child.wait_with_output().expect("wait child");
    assert!(
        !child_out.status.success(),
        "lody-app-server must reject shared data_dir held by lody daemon"
    );

    // Wait for daemon.json control socket and cleanly shut down the daemon.
    let meta = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Some(m) = DaemonRunMetadata::read(dir.path()) {
                return m;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("daemon run metadata written");
    let ctrl_sock = std::path::PathBuf::from(&meta.control_socket_path);
    let token = meta.token.clone();
    let (status_code, _resp) = tokio::task::spawn_blocking(move || {
        send_unix_http(
            &ctrl_sock,
            "POST",
            "/daemon-shutdown",
            token.as_deref(),
            Some(&json!({})),
        )
    })
    .await
    .expect("spawn_blocking join")
    .expect("send /daemon-shutdown");
    assert_eq!(status_code, 200);
    tokio::time::timeout(Duration::from_secs(3), daemon_task)
        .await
        .expect("daemon exits cleanly")
        .expect("daemon join")
        .expect("daemon ok");

    // Once daemon exited, DataDirLock acquires cleanly again.
    let reacquired = DataDirLock::acquire(dir.path(), APP_SERVER_VERSION, APP_PROTOCOL_VERSION)
        .expect("DataDirLock must succeed after daemon exits");
    drop(reacquired);
}
