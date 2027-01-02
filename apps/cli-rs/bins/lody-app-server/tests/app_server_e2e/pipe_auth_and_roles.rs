#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![forbid(unsafe_code)]

use super::*;

#[tokio::test]
async fn uds_raw_pipe_enforces_0600_flock_sun_path_and_never_writes_host_secret_to_disk() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let host_secret = "super-secret-host-key-999";
    let (state, _clock) = test_server_state(dir.path(), host_secret, None);

    // Oversized sun_path must fail closed before bind.
    let long_sock = dir.path().join("a".repeat(120)).join("too-long.sock");
    let long_err = start_uds_server(&long_sock, Arc::clone(&state))
        .err()
        .expect("oversized sun_path must be rejected");
    assert_eq!(long_err.kind, PortErrorKind::InvalidInput);

    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start UDS raw server");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let run_mode = fs::metadata(sock_path.parent().expect("run dir"))
            .expect("stat run dir")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(run_mode, 0o700, "run dir must enforce 0700 mode");

        let mode = fs::metadata(&sock_path)
            .expect("stat socket")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "UDS socket must strictly enforce 0600 mode");
    }

    // Attempting to start a second instance on the same socket path must fail Conflict via flock
    // without removing the active socket.
    let conflict = start_uds_server(&sock_path, Arc::clone(&state))
        .err()
        .expect("active flock must block second instance");
    assert_eq!(conflict.kind, PortErrorKind::Conflict);
    assert!(sock_path.exists(), "active socket must not be unlinked");

    // Verify app-server.json descriptor writes with 0600 and excludes secrets.
    let meta = AppServerEndpointMetadata {
        pid: std::process::id(),
        endpoint: server.endpoint.to_endpoint_uri(),
        protocol_version: APP_PROTOCOL_VERSION,
        version: "0.1.0".to_string(),
        transport: "raw-pipe-v1".to_string(),
    };
    let meta_path =
        AppServerEndpointMetadata::write_atomic(dir.path(), &meta).expect("write app-server.json");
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
    let meta_raw = fs::read_to_string(&meta_path).expect("read app-server.json");
    assert!(!meta_raw.contains(host_secret));

    // Verify host_secret is never persisted to daemon.json or anywhere in data_dir.
    assert!(!dir.path().join("run").join("daemon.json").exists());
    for entry in fs::read_dir(dir.path()).expect("read data_dir") {
        let path = entry.expect("dir entry").path();
        if path.is_file() {
            let content = fs::read_to_string(&path).unwrap_or_default();
            assert!(!content.contains(host_secret));
        }
    }

    AppServerEndpointMetadata::remove_if_pid(dir.path(), std::process::id());
    assert!(!meta_path.exists());
    server.shutdown().await;

    // After clean shutdown releases flock, a new instance can take over even if a stale socket exists.
    std::fs::write(&sock_path, b"stale").expect("create stale file");
    let restarted = start_uds_server(&sock_path, Arc::clone(&state))
        .expect("stale socket takeover after unlock");
    restarted.shutdown().await;
}

#[tokio::test]
async fn pre_handshake_calls_are_rejected_and_bad_auth_disconnects_silently() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-secret-1", Some("runner-tok-1"));
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. Business call before initialize must fail with NOT_INITIALIZED (-32000).
    let mut client = RawPipeClient::connect(&sock_path).await;
    client
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let err_val = client.recv_text_json().await;
    let err_resp: JsonRpcResponse = serde_json::from_value(err_val).expect("parse err");
    assert_eq!(
        err_resp.error.expect("expected error").code,
        error_codes::NOT_INITIALIZED
    );

    // 2. Binary frame before handshake must also be rejected.
    let bin = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        client.alloc_seq(),
        0,
        1,
        Some(HybridFrameHeader {
            correlation_id: Some("bin-pre".to_string()),
            stream_key: Some("doc-1".to_string()),
            ..HybridFrameHeader::default()
        }),
        vec![1, 2, 3],
    );
    client.send_frame(&bin).await;
    let bin_err_val = client.recv_text_json().await;
    let bin_err: JsonRpcResponse = serde_json::from_value(bin_err_val).expect("parse bin err");
    assert_eq!(
        bin_err.error.expect("expected error").code,
        error_codes::NOT_INITIALIZED
    );

    // 3. Business call after initialize (step 1) but BEFORE initialized (step 3) must fail.
    client
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(11),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::DesktopHost,
                    token: "host-secret-1".to_string(),
                    client_instance_id: "host-a".to_string(),
                    invocation_token: None,
                    capabilities: vec![],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: None,
                    last_ack_id: None,
                })
                .expect("serialize"),
            ),
        ))
        .await;
    let init_ok: JsonRpcResponse =
        serde_json::from_value(client.recv_text_json().await).expect("init ok");
    assert!(init_ok.result.is_some());

    client
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(12),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let mid_err: JsonRpcResponse =
        serde_json::from_value(client.recv_text_json().await).expect("mid err");
    assert_eq!(
        mid_err.error.expect("expected NOT_INITIALIZED").code,
        error_codes::NOT_INITIALIZED
    );
    drop(client);

    // 4. Anti-probing: wrong token / wrong role must disconnect immediately without echoing role/token hints.
    for (role, bad_tok) in [
        (ClientRole::DesktopHost, "wrong-secret"),
        (ClientRole::UiClient, "host-secret-1"),
        (ClientRole::AgentRunner, "ui_nonexistent"),
    ] {
        let mut probe = RawPipeClient::connect(&sock_path).await;
        probe
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(99),
                METHOD_INITIALIZE,
                Some(
                    serde_json::to_value(InitializeParams {
                        protocol_version: APP_PROTOCOL_VERSION,
                        role,
                        token: bad_tok.to_string(),
                        client_instance_id: "probe".to_string(),
                        invocation_token: None,
                        capabilities: vec![],
                        client_name: None,
                        client_version: None,
                        resume_connection_id: None,
                        last_ack_id: None,
                    })
                    .expect("serialize"),
                ),
            ))
            .await;
        let next = tokio::time::timeout(Duration::from_secs(2), probe.recv_message())
            .await
            .expect("probe close timeout");
        assert!(
            next.is_none(),
            "anti-probing expected silent disconnect, got {next:?}"
        );
    }

    server.shutdown().await;
}

#[tokio::test]
async fn desktop_host_single_master_epoch_preemption_and_reverse_kek_passkey_auth_roundtrip() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-secret-xyz", None);
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");
    let host_bridge = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));

    // Before any DesktopHost connects, reverse RPC returns Unavailable.
    let no_host_err = host_bridge
        .kek_wrap(HostKekWrapParams {
            namespace: "lody-oss".to_string(),
            key_id: "k1".to_string(),
            plaintext_kek_b64: "AQID".to_string(),
        })
        .await
        .expect_err("no host connected");
    assert_eq!(no_host_err.kind, PortErrorKind::Unavailable);

    // Connect DesktopHost A (epoch 1).
    let mut host_a = RawPipeClient::connect(&sock_path).await;
    let init_a = pipe_handshake(
        &mut host_a,
        ClientRole::DesktopHost,
        "host-secret-xyz",
        None,
        "electron-main-a",
    )
    .await;
    assert_eq!(init_a.connection_epoch, 1);
    host_a
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let status_a: JsonRpcResponse =
        serde_json::from_value(host_a.recv_text_json().await).expect("status_a");
    assert!(status_a.error.is_none());

    // Trigger all 4 Server->Client reverse requests while Host A handles them concurrently.
    let bridge_clone = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));
    let reverse_task = tokio::spawn(async move {
        let wrap = bridge_clone
            .kek_wrap(HostKekWrapParams {
                namespace: "lody-oss".to_string(),
                key_id: "k-main".to_string(),
                plaintext_kek_b64: "AAAA".to_string(),
            })
            .await
            .expect("kek_wrap");
        assert_eq!(wrap.wrapped_kek_b64, "WRAPPED_A");

        let unwrap = bridge_clone
            .kek_unwrap(HostKekUnwrapParams {
                namespace: "lody-oss".to_string(),
                key_id: "k-main".to_string(),
                wrapped_kek_b64: Some("WRAPPED_A".to_string()),
            })
            .await
            .expect("kek_unwrap");
        assert_eq!(unwrap.plaintext_kek_b64, "AAAA");

        let passkey = bridge_clone
            .passkey_assert(HostPasskeyAssertParams {
                challenge_b64: "Y2hhbGxlbmdl".to_string(),
                rp_id: "lody.ai".to_string(),
                allow_credential_ids_b64: vec![],
                ..Default::default()
            })
            .await
            .expect("passkey_assert");
        assert_eq!(passkey.assertion_b64, "U0lHTkVE");

        let auth = bridge_clone
            .auth_token(HostAuthTokenParams {
                server_id: "lody-cloud".to_string(),
                force_refresh: false,
                ..Default::default()
            })
            .await
            .expect("auth_token");
        assert_eq!(auth.token.as_deref(), Some("bearer-from-host-a"));
    });

    for _ in 0..4 {
        let req_val = host_a.recv_text_json().await;
        let req: JsonRpcRequest = serde_json::from_value(req_val).expect("parse reverse request");
        let reply = match req.method.as_str() {
            METHOD_HOST_KEK_WRAP => json!({ "keyId": "k-main", "wrappedKekB64": "WRAPPED_A" }),
            METHOD_HOST_KEK_UNWRAP => json!({ "plaintextKekB64": "AAAA" }),
            METHOD_HOST_PASSKEY_ASSERT => json!({ "assertionB64": "U0lHTkVE" }),
            METHOD_HOST_AUTH_TOKEN => json!({ "token": "bearer-from-host-a" }),
            other => panic!("unexpected reverse RPC method: {other}"),
        };
        host_a.send_json(&JsonRpcResponse::ok(req.id, reply)).await;
    }
    reverse_task.await.expect("reverse RPCs completed");

    // Connect DesktopHost B with valid host_secret -> preempts Host A gracefully with higher epoch.
    let mut host_b = RawPipeClient::connect(&sock_path).await;
    let init_b = pipe_handshake(
        &mut host_b,
        ClientRole::DesktopHost,
        "host-secret-xyz",
        None,
        "electron-main-b",
    )
    .await;
    assert!(init_b.connection_epoch > init_a.connection_epoch);
    host_b
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let status_b: JsonRpcResponse =
        serde_json::from_value(host_b.recv_text_json().await).expect("status_b");
    assert!(status_b.error.is_none());

    // Host A must receive host/preempted notification followed by explicit WireFrameKind::Close.
    let preempt_val = host_a.recv_text_json().await;
    let preempt_note: JsonRpcNotification =
        serde_json::from_value(preempt_val).expect("parse preempt note");
    assert_eq!(preempt_note.method, METHOD_HOST_PREEMPTED);
    let preempt_payload: HostPreemptedNotification =
        serde_json::from_value(preempt_note.params.expect("preempt params"))
            .expect("decode HostPreemptedNotification");
    assert_eq!(preempt_payload.old_epoch, init_a.connection_epoch);
    assert_eq!(preempt_payload.new_epoch, init_b.connection_epoch);

    let close_msg = tokio::time::timeout(Duration::from_secs(2), host_a.recv_message())
        .await
        .expect("timeout waiting for Host A close");
    assert!(
        close_msg.is_none()
            || close_msg
                .as_ref()
                .is_some_and(|m| m.kind == WireFrameKind::Close),
        "Host A must receive Close frame or EOF after preemption, got {close_msg:?}"
    );

    // Subsequent reverse RPC routes exclusively to Host B.
    let bridge_b = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));
    let rev_b = tokio::spawn(async move {
        bridge_b
            .kek_wrap(HostKekWrapParams {
                namespace: "lody-oss".to_string(),
                key_id: "k-b".to_string(),
                plaintext_kek_b64: "BBBB".to_string(),
            })
            .await
            .expect("Host B kek_wrap")
    });
    let req_b: JsonRpcRequest =
        serde_json::from_value(host_b.recv_text_json().await).expect("Host B reverse req");
    assert_eq!(req_b.method, METHOD_HOST_KEK_WRAP);
    host_b
        .send_json(&JsonRpcResponse::ok(
            req_b.id,
            json!({ "keyId": "k-b", "wrappedKekB64": "WRAPPED_B" }),
        ))
        .await;
    let res_b = rev_b.await.expect("Host B join");
    assert_eq!(res_b.wrapped_kek_b64, "WRAPPED_B");

    // Host B exercises DesktopHost control-plane methods.
    host_b
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(21),
            METHOD_DAEMON_START,
            Some(
                serde_json::to_value(DaemonStartParams {
                    workspace_id: Some(WorkspaceId("ws-corp".to_string())),
                    read_only_offline: false,
                    ..Default::default()
                })
                .expect("serialize"),
            ),
        ))
        .await;
    let daemon_resp: JsonRpcResponse =
        serde_json::from_value(host_b.recv_text_json().await).expect("daemon resp");
    let daemon_status: DaemonStatusResult =
        serde_json::from_value(daemon_resp.result.expect("status")).expect("decode");
    assert!(daemon_status.running);
    assert_eq!(daemon_status.connection_epoch, init_b.connection_epoch);

    server.shutdown().await;
}

#[tokio::test]
async fn ui_client_text_events_binary_doc_bridge_and_privilege_isolation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let (state, clock) = test_server_state(dir.path(), "host-secret-ui", None);
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. DesktopHost connects and mints a ui_token with TTL.
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-secret-ui",
        None,
        "electron-main",
    )
    .await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_UI_MINT_TOKEN,
        Some(
            serde_json::to_value(UiMintTokenParams {
                window_label: Some("main-window".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let mint_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("mint resp");
    let minted: UiMintTokenResult =
        serde_json::from_value(mint_resp.result.expect("mint result")).expect("decode");

    // 2. UiClient connects with minted ui_token.
    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "renderer-1",
    )
    .await;

    // Removed UiClient methods (`client/subscribe-events`, `doc-bridge/*`) fail closed.
    for (req_id, method, params) in [
        (3i64, "client/subscribe-events", json!({})),
        (
            4i64,
            "doc-bridge/subscribe-updates",
            json!({ "workspaceId": "ws-e2e", "docId": "doc-live-1" }),
        ),
        (
            5i64,
            "doc-bridge/open",
            json!({ "workspaceId": "ws-e2e", "docId": "doc-live-1" }),
        ),
    ] {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            method,
            Some(params),
        ))
        .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ui.recv_text_json().await).expect("removed method resp");
        assert!(
            resp.error.is_some(),
            "retired method '{method}' must be rejected"
        );
    }

    // Legacy ClientCommandDto::Session / Auth / Workspace / Today are forbidden for UiClient.
    for (req_id, cmd) in [
        (
            6i64,
            ClientCommandDto::Session {
                action: "list".to_string(),
                workspace_id: WorkspaceId("ws-ui".to_string()),
                session_id: None,
                turn_id: None,
                payload: json!({}),
            },
        ),
        (
            7i64,
            ClientCommandDto::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(WorkspaceId("ws-ui".to_string())),
                payload: json!({}),
            },
        ),
        (
            8i64,
            ClientCommandDto::Extended {
                namespace: "today".to_string(),
                action: "open_page".to_string(),
                schema_version: 1,
                payload: json!({ "workspaceId": "ws-ui" }),
            },
        ),
    ] {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            METHOD_CLIENT_EXECUTE,
            Some(serde_json::to_value(ClientExecuteParams { command: cmd }).expect("ser")),
        ))
        .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ui.recv_text_json().await).expect("legacy domain resp");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "narrowed UiClient must forbid legacy command"
        );
    }

    // Retired DocLocalUpdate binary frame is rejected with FORBIDDEN.
    let retired_bin = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        ui.alloc_seq(),
        ui.last_ack,
        2,
        Some(HybridFrameHeader {
            correlation_id: Some("retired-upd-1".to_string()),
            workspace_id: Some("ws-e2e".to_string()),
            stream_key: Some("doc-live-1".to_string()),
            ..HybridFrameHeader::default()
        }),
        vec![0x01, 0x02],
    );
    ui.send_frame(&retired_bin).await;
    let bin_err: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("retired binary err");
    assert_eq!(
        bin_err.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN)
    );

    // 4. Negative security tests: UiClient zero-key & cross-role isolation.
    let forbidden_requests = vec![
        ("profile/switch", json!({ "serverId": "evil" })),
        (METHOD_DAEMON_STOP, json!({})),
        (METHOD_UI_MINT_TOKEN, json!({})),
        (METHOD_MCP_LIST_TOOLS, json!({})),
        (
            METHOD_SESSION_CALL_TOOL,
            json!({ "workspaceId": "ws-ui", "sessionId": "s1", "toolName": "t" }),
        ),
        (
            METHOD_HOST_KEK_UNWRAP,
            json!({ "namespace": "a", "keyId": "b" }),
        ),
        ("e2ee/read-kek", json!({})),
        (
            METHOD_CLIENT_EXECUTE,
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::E2ee {
                    action: "read_kek".to_string(),
                    workspace_id: WorkspaceId("ws-ui".to_string()),
                    payload: json!({}),
                },
            })
            .expect("ser"),
        ),
        (
            METHOD_CLIENT_EXECUTE,
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Machine {
                    action: "credentials/read".to_string(),
                    workspace_id: None,
                    machine_id: None,
                    payload: json!({}),
                },
            })
            .expect("ser"),
        ),
        (
            METHOD_CLIENT_EXECUTE,
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "custody".to_string(),
                    action: "dump".to_string(),
                    schema_version: 1,
                    payload: json!({}),
                },
            })
            .expect("ser"),
        ),
    ];

    for (idx, (method, params)) in forbidden_requests.into_iter().enumerate() {
        let req_id = RequestId::Number(100 + idx as i64);
        ui.send_json(&JsonRpcRequest::new(req_id, method, Some(params)))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ui.recv_text_json().await).expect("forbidden resp");
        let err = resp.error.unwrap_or_else(|| {
            panic!("UiClient must be forbidden from calling '{method}'");
        });
        assert_eq!(
            err.code,
            error_codes::FORBIDDEN,
            "expected FORBIDDEN for UiClient calling '{method}', got {err:?}"
        );
    }

    // 5. Expired ui_token must fail authentication silently.
    clock.advance_ms(120_000);
    let mut expired_ui = RawPipeClient::connect(&sock_path).await;
    expired_ui
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::UiClient,
                    token: minted.ui_token,
                    client_instance_id: "renderer-expired".to_string(),
                    invocation_token: None,
                    capabilities: vec![],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: None,
                    last_ack_id: None,
                })
                .expect("serialize"),
            ),
        ))
        .await;
    let next = tokio::time::timeout(Duration::from_secs(2), expired_ui.recv_message())
        .await
        .expect("close timeout");
    assert!(next.is_none());

    server.shutdown().await;
}

#[tokio::test]
async fn agent_runner_scope_binding_and_privilege_isolation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let sample_file = dir.path().join("notes.txt");
    fs::write(&sample_file, b"hello lody").expect("write sample file");

    let (state, _clock) = test_server_state(dir.path(), "host-secret-runner", None);
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // DesktopHost mints a session/turn-scoped runner_token + invocation_token.
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-secret-runner",
        None,
        "electron-main",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_RUNNER_MINT_TOKEN,
        Some(
            serde_json::to_value(RunnerMintTokenParams {
                workspace_id: Some("ws-1".to_string()),
                session_id: Some("sess-1".to_string()),
                turn_id: Some("turn-1".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let mint_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("mint resp");
    let minted: RunnerMintTokenResult =
        serde_json::from_value(mint_resp.result.expect("runner mint")).expect("decode");

    // AgentRunner connects with runner_token + invocation_token.
    let mut runner = RawPipeClient::connect(&sock_path).await;
    let init = pipe_handshake(
        &mut runner,
        ClientRole::AgentRunner,
        &minted.runner_token,
        minted.invocation_token.as_deref(),
        "mcp-runner-1",
    )
    .await;
    let bound = init.bound_scope.expect("bound invocation scope");
    assert_eq!(bound.session_id, "sess-1");
    assert_eq!(bound.turn_id.as_deref(), Some("turn-1"));

    let allowed_calls = vec![
        (
            METHOD_MACHINE_RPC,
            serde_json::to_value(MachineRpcParams {
                machine_id: Some("m-1".to_string()),
                workspace_id: Some("ws-1".to_string()),
                session_id: Some("sess-1".to_string()),
                turn_id: Some("turn-1".to_string()),
                method: "session/live-status".to_string(),
                params: json!({ "sessionId": "sess-1" }),
            })
            .expect("ser"),
        ),
        (
            METHOD_MCP_LIST_TOOLS,
            serde_json::to_value(McpListToolsParams {
                workspace_id: Some("ws-1".to_string()),
                session_id: Some("sess-1".to_string()),
            })
            .expect("ser"),
        ),
        (
            METHOD_MCP_CALL_TOOL,
            serde_json::to_value(McpCallToolParams {
                workspace_id: Some("ws-1".to_string()),
                session_id: Some("sess-1".to_string()),
                turn_id: Some("turn-1".to_string()),
                tool_name: "lody_today".to_string(),
                arguments: json!({}),
            })
            .expect("ser"),
        ),
        (
            METHOD_SESSION_CALL_TOOL,
            serde_json::to_value(SessionCallToolParams {
                workspace_id: "ws-1".to_string(),
                session_id: "sess-1".to_string(),
                turn_id: Some("turn-1".to_string()),
                tool_name: "read_file".to_string(),
                arguments: json!({ "path": "notes.txt" }),
            })
            .expect("ser"),
        ),
        (
            METHOD_FILE_RESOLVE_LOCAL,
            serde_json::to_value(FileResolveLocalParams {
                workspace_id: "ws-1".to_string(),
                session_id: "sess-1".to_string(),
                path: "notes.txt".to_string(),
            })
            .expect("ser"),
        ),
        (
            METHOD_PREVIEW_ENDPOINT_REPORT,
            serde_json::to_value(PreviewEndpointReportParams {
                workspace_id: "ws-1".to_string(),
                session_id: "sess-1".to_string(),
                protocol: "http".to_string(),
                host: "127.0.0.1".to_string(),
                port: 5173,
                path: Some("/".to_string()),
                dev_server_type: Some("vite".to_string()),
            })
            .expect("ser"),
        ),
        (
            METHOD_PREVIEW_ENDPOINT_STATUS,
            serde_json::to_value(PreviewEndpointStatusParams {
                workspace_id: "ws-1".to_string(),
                session_id: "sess-1".to_string(),
            })
            .expect("ser"),
        ),
        (
            METHOD_PREVIEW_ENDPOINT_REVOKE,
            serde_json::to_value(PreviewEndpointRevokeParams {
                workspace_id: "ws-1".to_string(),
                session_id: "sess-1".to_string(),
                endpoint_id: None,
            })
            .expect("ser"),
        ),
    ];

    for (idx, (method, params)) in allowed_calls.into_iter().enumerate() {
        let req_id = RequestId::Number(10 + idx as i64);
        runner
            .send_json(&JsonRpcRequest::new(req_id, method, Some(params)))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("allowed resp");
        assert!(
            resp.error.is_none(),
            "AgentRunner allowed call '{method}' failed: {:?}",
            resp.error
        );
    }

    let forbidden_calls = vec![
        ("profile/switch", json!({ "serverId": "lody-cloud" })),
        (METHOD_UI_MINT_TOKEN, json!({})),
        (
            METHOD_CLIENT_EXECUTE,
            json!({
                "command": {
                    "domain": "session",
                    "action": "send_chat",
                    "workspace_id": "ws-1",
                    "session_id": "sess-1",
                    "payload": {}
                }
            }),
        ),
        ("doc-bridge/open", json!({ "docId": "doc-1" })),
        (
            METHOD_HOST_KEK_WRAP,
            json!({ "namespace": "a", "keyId": "b", "plaintextKekB64": "QQ==" }),
        ),
        (
            METHOD_MACHINE_RPC,
            json!({ "method": "e2ee/pair-device", "params": {} }),
        ),
        (
            METHOD_MACHINE_RPC,
            json!({ "method": "permission/approve", "params": {} }),
        ),
        (
            METHOD_MACHINE_RPC,
            json!({ "method": "host/kek-unwrap", "params": {} }),
        ),
        (
            METHOD_SESSION_CALL_TOOL,
            json!({
                "workspaceId": "ws-1",
                "sessionId": "sess-OTHER",
                "turnId": "turn-1",
                "toolName": "read_file",
                "arguments": {}
            }),
        ),
        (
            METHOD_SESSION_CALL_TOOL,
            json!({
                "workspaceId": "ws-1",
                "sessionId": "sess-1",
                "turnId": "turn-OTHER",
                "toolName": "read_file",
                "arguments": {}
            }),
        ),
        (
            METHOD_FILE_RESOLVE_LOCAL,
            json!({
                "workspaceId": "ws-1",
                "sessionId": "sess-1",
                "path": "../../etc/passwd"
            }),
        ),
    ];

    for (idx, (method, params)) in forbidden_calls.into_iter().enumerate() {
        let req_id = RequestId::Number(200 + idx as i64);
        runner
            .send_json(&JsonRpcRequest::new(req_id, method, Some(params)))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("forbidden resp");
        let err = resp.error.unwrap_or_else(|| {
            panic!("AgentRunner must be forbidden from '{method}'");
        });
        assert_eq!(err.code, error_codes::FORBIDDEN);
    }

    // AgentRunner cannot send DocLocalUpdate binary frames.
    let bin = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        runner.alloc_seq(),
        runner.last_ack,
        1,
        Some(HybridFrameHeader {
            correlation_id: Some("runner-bin-1".to_string()),
            stream_key: Some("doc-1".to_string()),
            ..HybridFrameHeader::default()
        }),
        vec![9, 8, 7],
    );
    runner.send_frame(&bin).await;
    let bin_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("bin err");
    assert_eq!(
        bin_resp.error.expect("forbidden bin").code,
        error_codes::FORBIDDEN
    );

    server.shutdown().await;
}

#[tokio::test]
async fn x01_agent_runner_machine_rpc_blocks_params_session_spoof_and_unlisted_methods() {
    use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
    use lody_ports::SessionId;

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("x01.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-x01".to_string(),
        None,
        clock,
        ids,
    );
    cfg.initial_agent_subsystem_enabled = true;
    cfg.daemon_config.use_storage_lease = false;
    let state = build_assembled_server_state(cfg)
        .await
        .expect("build assembled server");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start uds");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-x01",
        None,
        "desktop-x01",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_RUNNER_MINT_TOKEN,
        Some(
            serde_json::to_value(RunnerMintTokenParams {
                workspace_id: Some("ws-1".to_string()),
                session_id: Some("sess-1".to_string()),
                turn_id: Some("turn-1".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let minted: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("mint result"),
    )
    .expect("decode mint");

    let mut runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut runner,
        ClientRole::AgentRunner,
        &minted.runner_token,
        minted.invocation_token.as_deref(),
        "runner-x01",
    )
    .await;

    // 1. P0 counterexample: omit top-level sessionId and put params.sessionId = "sess-2" -> FORBIDDEN.
    let spoof_cases = vec![
        (
            "session/cancel",
            json!({
                "method": "session/cancel",
                "params": { "sessionId": "sess-2" }
            }),
        ),
        (
            "session/steer",
            json!({
                "sessionId": "sess-1",
                "method": "session/steer",
                "params": { "nested": { "sessionId": "sess-2" } }
            }),
        ),
        (
            "session/dispatch-turn",
            json!({
                "method": "session/dispatch-turn",
                "params": { "workspaceId": "ws-other", "sessionId": "sess-1" }
            }),
        ),
        (
            "session/live-status",
            json!({
                "method": "session/live-status",
                "params": { "sessionId": "sess-1", "turnId": "turn-other" }
            }),
        ),
        (
            "unlisted sub-method",
            json!({
                "method": "session/send-personal-message",
                "params": { "sessionId": "sess-1" }
            }),
        ),
    ];
    for (idx, (label, params)) in spoof_cases.into_iter().enumerate() {
        runner
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(10 + idx as i64),
                METHOD_MACHINE_RPC,
                Some(params),
            ))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("resp");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "X-01 counterexample '{label}' must fail closed with FORBIDDEN"
        );
    }

    // 2. Direct DaemonAgentRunnerPort::machine_rpc rejects unscoped calls (never falls back to LocalHost).
    let unscoped_err = state
        .ports
        .agent_port
        .machine_rpc(
            MachineRpcParams {
                machine_id: None,
                workspace_id: Some("ws-1".to_string()),
                session_id: Some("sess-1".to_string()),
                turn_id: None,
                method: "machine/ping".to_string(),
                params: json!({}),
            },
            None,
        )
        .await
        .expect_err("unscoped machine_rpc must fail closed");
    assert_eq!(unscoped_err.kind, PortErrorKind::Forbidden);

    // 3. entry::dispatch_machine_rpc_value rejects params.sessionId mismatch against bound hint.
    let runtime = state.agent_subsystem.active_runtime().expect("runtime");
    let caller = lody_app::VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId("ws-1".to_string()),
        session_id: SessionId("sess-1".to_string()),
        machine_id: lody_app::MachineId("m-1".to_string()),
        account_id: None,
    };
    let entry_err = lody_entry::dispatch_machine_rpc_value(
        runtime,
        "m-1",
        caller,
        WorkspaceId("ws-1".to_string()),
        "session/cancel",
        Some("sess-1"),
        &json!({ "sessionId": "sess-2" }),
    )
    .await
    .expect_err("dispatch_machine_rpc_value must reject params.sessionId mismatch");
    assert_eq!(entry_err.kind, PortErrorKind::Forbidden);

    server.shutdown().await;
    state.agent_subsystem.shutdown().await;
}
#[tokio::test]
async fn x03_ui_client_cannot_export_notification_keys_via_client_execute() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("x03.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-x03", None);
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start uds");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-x03",
        None,
        "desktop-x03",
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
    .expect("decode ui mint");

    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &ui_mint.ui_token,
        None,
        "ui-x03",
    )
    .await;

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::E2ee {
                    action: "export_notification_keys".to_string(),
                    workspace_id: WorkspaceId("ws-1".to_string()),
                    payload: json!({}),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let resp: JsonRpcResponse = serde_json::from_value(ui.recv_text_json().await).expect("resp");
    assert_eq!(
        resp.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN),
        "X-03: UiClient export_notification_keys must be rejected with FORBIDDEN"
    );

    server.shutdown().await;
}

#[tokio::test]
async fn ui_client_authorizes_desktop_e2ee_lifecycle_actions_and_blocks_key_export() {
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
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
        agent_port: Arc::new(StubAgentRunnerPort::new(dir.path().to_path_buf())),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-desktop-e2ee-ui".to_string(),
        None,
        ports,
        Duration::from_millis(200),
    )
    .expect("build state");
    let (ui_token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        Some("main".to_string()),
        Some(60_000),
    );

    let (client_io, server_io) = tokio::io::duplex(256 * 1024);
    let (srv_read, srv_write) = tokio::io::split(server_io);
    let srv_state = Arc::clone(&state);
    let srv_task = tokio::spawn(async move {
        serve_ndjson_stream(
            srv_read,
            srv_write,
            srv_state,
            "stdio-desktop-e2ee-ui".to_string(),
        )
        .await
    });

    let (cli_read, mut cli_write) = tokio::io::split(client_io);
    let mut lines = TokioBufReader::new(cli_read).lines();

    // Handshake as UiClient (same role Electron renderer uses over Mojo bridge)
    let init_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::UiClient,
                token: ui_token,
                client_instance_id: "ui-desktop-e2ee".to_string(),
                invocation_token: None,
                capabilities: Vec::new(),
                client_name: Some("electron-renderer".to_string()),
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
                ClientRole::UiClient,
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
        "desktop_content_streams_token",
        "desktop_private",
        "desktop_seal",
        "desktop_open_content",
        "desktop_prepare_dispatch",
        "desktop_accept_dispatch_response",
        "desktop_prepare_feature_rpc",
        "desktop_accept_feature_rpc_response",
        "desktop_sign_permission_response",
        "desktop_sign_schedule_declaration",
        "desktop_sign_fork_claim_resolution",
        "desktop_prepare_local_agent",
        "desktop_admit_local_agent",
        "desktop_reset_local_agent",
    ];
    // When desktop_window() is None (StubLodyClientPort), router MUST fail closed (UNAVAILABLE)
    // and never fall back to client_port.execute().
    for (idx, action) in desktop_actions.iter().enumerate() {
        let req_id = (idx as i64) + 10;
        let exec_line = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            METHOD_CLIENT_EXECUTE,
            Some(
                serde_json::to_value(ClientExecuteParams {
                    command: ClientCommandDto::E2ee {
                        action: (*action).to_string(),
                        workspace_id: WorkspaceId("ws-desktop-e2ee".to_string()),
                        payload: json!({}),
                    },
                })
                .expect("ser exec"),
            ),
        ))
        .expect("json");
        cli_write
            .write_all(format!("{exec_line}\n").as_bytes())
            .await
            .expect("write exec");
        cli_write.flush().await.expect("flush exec");

        let reply_line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("timeout waiting for desktop e2ee reply")
            .expect("read reply")
            .expect("some reply");
        let reply: JsonRpcResponse = serde_json::from_str(&reply_line).expect("parse reply");
        assert_eq!(reply.id, RequestId::Number(req_id));
        let err = reply
            .error
            .expect("StubLodyClientPort with desktop_window() == None must fail closed");
        assert_ne!(
            err.code,
            error_codes::FORBIDDEN,
            "UiClient should pass authorization for '{action}' before hitting fail-closed desktop_window"
        );
        assert_eq!(
            err.code,
            error_codes::UNAVAILABLE,
            "expected UNAVAILABLE when desktop_window() is None for '{action}', got {err:?}"
        );
    }

    // Forbidden key-export and legacy rewrap_kek actions must fail closed with -32002 (Forbidden).
    for (req_id, forbidden_action) in [
        (99i64, "export_notification_keys"),
        (100i64, "rewrap_kek"),
        (101i64, "read_kek"),
    ] {
        let forbidden_line = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            METHOD_CLIENT_EXECUTE,
            Some(
                serde_json::to_value(ClientExecuteParams {
                    command: ClientCommandDto::E2ee {
                        action: forbidden_action.to_string(),
                        workspace_id: WorkspaceId("ws-desktop-e2ee".to_string()),
                        payload: json!({}),
                    },
                })
                .expect("ser forbidden"),
            ),
        ))
        .expect("json");
        cli_write
            .write_all(format!("{forbidden_line}\n").as_bytes())
            .await
            .expect("write forbidden");
        cli_write.flush().await.expect("flush forbidden");
        let forbidden_reply_line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("timeout waiting for forbidden reply")
            .expect("read forbidden reply")
            .expect("some forbidden reply");
        let forbidden_reply: JsonRpcResponse =
            serde_json::from_str(&forbidden_reply_line).expect("parse forbidden reply");
        assert_eq!(forbidden_reply.id, RequestId::Number(req_id));
        let err = forbidden_reply
            .error
            .expect("forbidden E2EE action must be rejected for UiClient");
        assert_eq!(err.code, error_codes::FORBIDDEN);
    }

    cli_write.shutdown().await.expect("shutdown write");
    drop(cli_write);
    drop(lines);
    srv_task.await.expect("srv join").expect("srv ok");
}
