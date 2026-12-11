#![forbid(unsafe_code)]

use futures_util::{SinkExt, StreamExt};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, BinaryFrame, BinaryFrameKind, ClientCommandDto, ClientExecuteParams,
    ClientRole, DaemonStartParams, DaemonStatusResult, DocBridgeOpenParams, DocBridgeOpenResult,
    DocBridgeSubscribeParams, FileResolveLocalParams, HostAuthTokenParams, HostKekUnwrapParams,
    HostKekWrapParams, HostPasskeyAssertParams, HostPreemptedNotification, InitializeParams,
    InitializeResult, InitializedNotification, JsonRpcNotification, JsonRpcRequest,
    JsonRpcResponse, METHOD_CLIENT_EVENT, METHOD_CLIENT_EXECUTE, METHOD_CLIENT_SUBSCRIBE_EVENTS,
    METHOD_DAEMON_START, METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP, METHOD_DOC_BRIDGE_OPEN,
    METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, METHOD_FILE_RESOLVE_LOCAL, METHOD_HOST_AUTH_TOKEN,
    METHOD_HOST_KEK_UNWRAP, METHOD_HOST_KEK_WRAP, METHOD_HOST_PASSKEY_ASSERT,
    METHOD_HOST_PREEMPTED, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_MACHINE_RPC,
    METHOD_MCP_CALL_TOOL, METHOD_MCP_LIST_TOOLS, METHOD_PREVIEW_ENDPOINT_REPORT,
    METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_STATUS, METHOD_PROFILE_SWITCH,
    METHOD_RUNNER_MINT_TOKEN, METHOD_SESSION_CALL_TOOL, METHOD_UI_MINT_TOKEN, MachineRpcParams,
    McpCallToolParams, McpListToolsParams, PreviewEndpointReportParams,
    PreviewEndpointRevokeParams, PreviewEndpointStatusParams, ProfileSwitchParams, RequestId,
    RunnerMintTokenParams, RunnerMintTokenResult, SessionCallToolParams, UiMintTokenParams,
    UiMintTokenResult, error_codes,
};
use lody_app_server::build_default_server_state;
use lody_app_server::ports::RemoteDesktopHostBridge;
use lody_app_server::router::AppServerState;
use lody_app_server::transport::{serve_ndjson_stream, start_uds_websocket_server};
use lody_ports::{PortErrorKind, SequentialIdGenerator, VirtualClock, WorkspaceId};
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as TokioBufReader};
use tokio::net::UnixStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;

type UdsWsClient = WebSocketStream<UnixStream>;

fn test_server_state(
    data_dir: &std::path::Path,
    host_secret: &str,
    startup_runner_token: Option<&str>,
) -> (Arc<AppServerState>, Arc<VirtualClock>) {
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let state = build_default_server_state(
        data_dir.to_path_buf(),
        host_secret.to_string(),
        startup_runner_token.map(str::to_string),
        clock.clone(),
        ids,
        Duration::from_millis(500),
    )
    .expect("build server state");
    (state, clock)
}

async fn connect_uds_ws(socket_path: &std::path::Path) -> UdsWsClient {
    let stream = UnixStream::connect(socket_path)
        .await
        .expect("connect to UDS socket");
    let (ws, _resp) = tokio_tungstenite::client_async("ws://localhost/", stream)
        .await
        .expect("upgrade to WebSocket over UDS");
    ws
}

async fn ws_send_json<T: serde::Serialize>(ws: &mut UdsWsClient, value: &T) {
    let text = serde_json::to_string(value).expect("serialize JSON-RPC frame");
    ws.send(Message::Text(text.into()))
        .await
        .expect("send WS text frame");
}

async fn ws_recv_text_json(ws: &mut UdsWsClient) -> Value {
    loop {
        let next = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("timeout waiting for WS frame")
            .expect("WS stream ended unexpectedly")
            .expect("WS frame error");
        match next {
            Message::Text(txt) => {
                return serde_json::from_str(txt.as_str()).expect("parse WS JSON");
            }
            Message::Ping(p) => {
                ws.send(Message::Pong(p)).await.expect("pong");
            }
            other => panic!("expected Text frame, got {other:?}"),
        }
    }
}

async fn ws_recv_binary(ws: &mut UdsWsClient) -> BinaryFrame {
    loop {
        let next = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("timeout waiting for WS binary frame")
            .expect("WS stream ended unexpectedly")
            .expect("WS frame error");
        match next {
            Message::Binary(bytes) => {
                return BinaryFrame::decode(&bytes).expect("decode BinaryFrame");
            }
            Message::Ping(p) => {
                ws.send(Message::Pong(p)).await.expect("pong");
            }
            other => panic!("expected Binary frame, got {other:?}"),
        }
    }
}

async fn ws_handshake(
    ws: &mut UdsWsClient,
    role: ClientRole,
    token: &str,
    invocation_token: Option<&str>,
    instance_id: &str,
) -> InitializeResult {
    let init_req = JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role,
                token: token.to_string(),
                client_instance_id: instance_id.to_string(),
                invocation_token: invocation_token.map(str::to_string),
                capabilities: vec!["ws-uds".to_string()],
                client_name: Some("test-client".to_string()),
                client_version: Some("0.1.0".to_string()),
            })
            .expect("serialize InitializeParams"),
        ),
    );
    ws_send_json(ws, &init_req).await;
    let resp_val = ws_recv_text_json(ws).await;
    let resp: JsonRpcResponse = serde_json::from_value(resp_val).expect("parse InitializeResponse");
    assert!(
        resp.error.is_none(),
        "unexpected init error: {:?}",
        resp.error
    );
    let init_result: InitializeResult =
        serde_json::from_value(resp.result.expect("init result")).expect("decode InitializeResult");
    assert_eq!(init_result.role, role);

    let done_note = JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(APP_PROTOCOL_VERSION, role))
                .expect("serialize InitializedNotification"),
        ),
    );
    ws_send_json(ws, &done_note).await;
    init_result
}

#[tokio::test]
async fn uds_websocket_enforces_0600_and_never_writes_host_secret_to_disk() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let host_secret = "super-secret-host-key-999";
    let (state, _clock) = test_server_state(dir.path(), host_secret, None);

    let server = start_uds_websocket_server(&sock_path, Arc::clone(&state))
        .expect("start UDS WebSocket server");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&sock_path)
            .expect("stat socket")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "UDS socket must strictly enforce 0600 mode");
    }

    // Verify host_secret is never persisted to daemon.json or anywhere in data_dir.
    assert!(!dir.path().join("run").join("daemon.json").exists());
    for entry in fs::read_dir(dir.path()).expect("read data_dir") {
        let path = entry.expect("dir entry").path();
        if path.is_file() {
            let content = fs::read_to_string(&path).unwrap_or_default();
            assert!(!content.contains(host_secret));
        }
    }

    server.shutdown().await;
}

#[tokio::test]
async fn pre_handshake_calls_are_rejected_and_bad_auth_disconnects_silently() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-secret-1", Some("runner-tok-1"));
    let server = start_uds_websocket_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. Business call before initialize must fail with NOT_INITIALIZED (-32000).
    let mut ws = connect_uds_ws(&sock_path).await;
    ws_send_json(
        &mut ws,
        &JsonRpcRequest::new(RequestId::Number(10), METHOD_DAEMON_STATUS, Some(json!({}))),
    )
    .await;
    let err_val = ws_recv_text_json(&mut ws).await;
    let err_resp: JsonRpcResponse = serde_json::from_value(err_val).expect("parse err");
    assert_eq!(
        err_resp.error.expect("expected error").code,
        error_codes::NOT_INITIALIZED
    );

    // 2. Binary frame before handshake must also be rejected.
    let bin = BinaryFrame::new(
        BinaryFrameKind::DocLocalUpdate,
        "bin-pre",
        "doc-1",
        vec![1, 2, 3],
    )
    .encode()
    .expect("encode binary");
    ws.send(Message::Binary(bin.into()))
        .await
        .expect("send bin");
    let bin_err_val = ws_recv_text_json(&mut ws).await;
    let bin_err: JsonRpcResponse = serde_json::from_value(bin_err_val).expect("parse bin err");
    assert_eq!(
        bin_err.error.expect("expected error").code,
        error_codes::NOT_INITIALIZED
    );

    // 3. Business call after initialize (step 1) but BEFORE initialized (step 3) must fail.
    ws_send_json(
        &mut ws,
        &JsonRpcRequest::new(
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
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let init_ok: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut ws).await).expect("init ok");
    assert!(init_ok.result.is_some());

    ws_send_json(
        &mut ws,
        &JsonRpcRequest::new(RequestId::Number(12), METHOD_DAEMON_STATUS, Some(json!({}))),
    )
    .await;
    let mid_err: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut ws).await).expect("mid err");
    assert_eq!(
        mid_err.error.expect("expected NOT_INITIALIZED").code,
        error_codes::NOT_INITIALIZED
    );
    drop(ws);

    // 4. Anti-probing: wrong token / wrong role must disconnect immediately without echoing role/token hints.
    for (role, bad_tok) in [
        (ClientRole::DesktopHost, "wrong-secret"),
        (ClientRole::UiClient, "host-secret-1"),
        (ClientRole::AgentRunner, "ui_nonexistent"),
    ] {
        let mut probe = connect_uds_ws(&sock_path).await;
        ws_send_json(
            &mut probe,
            &JsonRpcRequest::new(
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
                    })
                    .expect("serialize"),
                ),
            ),
        )
        .await;
        let next = tokio::time::timeout(Duration::from_secs(2), probe.next())
            .await
            .expect("probe close timeout");
        match next {
            None | Some(Ok(Message::Close(None))) | Some(Err(_)) => {}
            Some(Ok(Message::Close(Some(frame)))) => {
                assert!(
                    frame.reason.is_empty(),
                    "anti-probing must not leak hint in close reason: {}",
                    frame.reason
                );
            }
            Some(Ok(other)) => panic!("anti-probing expected silent disconnect, got {other:?}"),
        }
    }

    server.shutdown().await;
}

#[tokio::test]
async fn desktop_host_single_master_epoch_preemption_and_reverse_kek_passkey_auth_roundtrip() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-secret-xyz", None);
    let server = start_uds_websocket_server(&sock_path, Arc::clone(&state)).expect("start server");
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
    let mut host_a = connect_uds_ws(&sock_path).await;
    let init_a = ws_handshake(
        &mut host_a,
        ClientRole::DesktopHost,
        "host-secret-xyz",
        None,
        "electron-main-a",
    )
    .await;
    assert_eq!(init_a.connection_epoch, 1);
    // Confirm server processed `initialized` notification before triggering in-process reverse RPC.
    ws_send_json(
        &mut host_a,
        &JsonRpcRequest::new(RequestId::Number(2), METHOD_DAEMON_STATUS, Some(json!({}))),
    )
    .await;
    let status_a: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host_a).await).expect("status_a");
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
            })
            .await
            .expect("passkey_assert");
        assert_eq!(passkey.assertion_b64, "U0lHTkVE");

        let auth = bridge_clone
            .auth_token(HostAuthTokenParams {
                server_id: "lody-cloud".to_string(),
                force_refresh: false,
            })
            .await
            .expect("auth_token");
        assert_eq!(auth.token.as_deref(), Some("bearer-from-host-a"));
    });

    for _ in 0..4 {
        let req_val = ws_recv_text_json(&mut host_a).await;
        let req: JsonRpcRequest = serde_json::from_value(req_val).expect("parse reverse request");
        let reply = match req.method.as_str() {
            METHOD_HOST_KEK_WRAP => json!({ "keyId": "k-main", "wrappedKekB64": "WRAPPED_A" }),
            METHOD_HOST_KEK_UNWRAP => json!({ "plaintextKekB64": "AAAA" }),
            METHOD_HOST_PASSKEY_ASSERT => json!({ "assertionB64": "U0lHTkVE" }),
            METHOD_HOST_AUTH_TOKEN => json!({ "token": "bearer-from-host-a" }),
            other => panic!("unexpected reverse RPC method: {other}"),
        };
        ws_send_json(&mut host_a, &JsonRpcResponse::ok(req.id, reply)).await;
    }
    reverse_task.await.expect("reverse RPCs completed");

    // Connect DesktopHost B with valid host_secret -> preempts Host A gracefully with higher epoch.
    let mut host_b = connect_uds_ws(&sock_path).await;
    let init_b = ws_handshake(
        &mut host_b,
        ClientRole::DesktopHost,
        "host-secret-xyz",
        None,
        "electron-main-b",
    )
    .await;
    assert!(init_b.connection_epoch > init_a.connection_epoch);
    ws_send_json(
        &mut host_b,
        &JsonRpcRequest::new(RequestId::Number(2), METHOD_DAEMON_STATUS, Some(json!({}))),
    )
    .await;
    let status_b: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host_b).await).expect("status_b");
    assert!(status_b.error.is_none());

    // Host A must receive host/preempted notification followed by Close.
    let preempt_val = ws_recv_text_json(&mut host_a).await;
    let preempt_note: JsonRpcNotification =
        serde_json::from_value(preempt_val).expect("parse preempt note");
    assert_eq!(preempt_note.method, METHOD_HOST_PREEMPTED);
    let preempt_payload: HostPreemptedNotification =
        serde_json::from_value(preempt_note.params.expect("preempt params"))
            .expect("decode HostPreemptedNotification");
    assert_eq!(preempt_payload.old_epoch, init_a.connection_epoch);
    assert_eq!(preempt_payload.new_epoch, init_b.connection_epoch);

    let close_msg = tokio::time::timeout(Duration::from_secs(2), host_a.next())
        .await
        .expect("timeout waiting for Host A close");
    assert!(
        matches!(close_msg, None | Some(Ok(Message::Close(_)))),
        "Host A must be closed after preemption, got {close_msg:?}"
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
        serde_json::from_value(ws_recv_text_json(&mut host_b).await).expect("Host B reverse req");
    assert_eq!(req_b.method, METHOD_HOST_KEK_WRAP);
    ws_send_json(
        &mut host_b,
        &JsonRpcResponse::ok(
            req_b.id,
            json!({ "keyId": "k-b", "wrappedKekB64": "WRAPPED_B" }),
        ),
    )
    .await;
    let res_b = rev_b.await.expect("Host B join");
    assert_eq!(res_b.wrapped_kek_b64, "WRAPPED_B");

    // Host B exercises DesktopHost control-plane methods.
    ws_send_json(
        &mut host_b,
        &JsonRpcRequest::new(
            RequestId::Number(20),
            METHOD_PROFILE_SWITCH,
            Some(
                serde_json::to_value(ProfileSwitchParams {
                    server_id: "acme-corp".to_string(),
                    server_origin: Some("https://acme.example".to_string()),
                    discovery_json: None,
                    initial_workspace_id: Some(WorkspaceId("ws-corp".to_string())),
                    read_only_offline: false,
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let profile_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host_b).await).expect("profile resp");
    assert!(profile_resp.error.is_none());

    ws_send_json(
        &mut host_b,
        &JsonRpcRequest::new(
            RequestId::Number(21),
            METHOD_DAEMON_START,
            Some(
                serde_json::to_value(DaemonStartParams {
                    workspace_id: Some(WorkspaceId("ws-corp".to_string())),
                    read_only_offline: false,
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let daemon_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host_b).await).expect("daemon resp");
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
    let server = start_uds_websocket_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. DesktopHost connects and mints a ui_token with TTL.
    let mut host = connect_uds_ws(&sock_path).await;
    ws_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-secret-ui",
        None,
        "electron-main",
    )
    .await;

    ws_send_json(
        &mut host,
        &JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_UI_MINT_TOKEN,
            Some(
                serde_json::to_value(UiMintTokenParams {
                    window_label: Some("main-window".to_string()),
                    ttl_ms: Some(60_000),
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let mint_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host).await).expect("mint resp");
    let minted: UiMintTokenResult =
        serde_json::from_value(mint_resp.result.expect("mint result")).expect("decode");

    // 2. UiClient connects with minted ui_token.
    let mut ui = connect_uds_ws(&sock_path).await;
    ws_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "renderer-1",
    )
    .await;

    // Subscribe to ClientEvents and execute a valid ClientCommand -> triggers Status/execute.
    ws_send_json(
        &mut ui,
        &JsonRpcRequest::new(
            RequestId::Number(3),
            METHOD_CLIENT_SUBSCRIBE_EVENTS,
            Some(json!({})),
        ),
    )
    .await;
    let sub_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut ui).await).expect("sub resp");
    assert!(sub_resp.error.is_none());

    // Host starts daemon -> emits ClientEvent pushed to UiClient over `client/event`.
    ws_send_json(
        &mut host,
        &JsonRpcRequest::new(
            RequestId::Number(3),
            METHOD_DAEMON_START,
            Some(json!({ "workspaceId": "ws-ui" })),
        ),
    )
    .await;
    let _host_start_resp = ws_recv_text_json(&mut host).await;

    let pushed_event: JsonRpcNotification =
        serde_json::from_value(ws_recv_text_json(&mut ui).await).expect("pushed client/event");
    assert_eq!(pushed_event.method, METHOD_CLIENT_EVENT);

    // UiClient executes a permitted session command.
    ws_send_json(
        &mut ui,
        &JsonRpcRequest::new(
            RequestId::Number(4),
            METHOD_CLIENT_EXECUTE,
            Some(
                serde_json::to_value(ClientExecuteParams {
                    command: ClientCommandDto::Session {
                        action: "list".to_string(),
                        workspace_id: WorkspaceId("ws-ui".to_string()),
                        session_id: None,
                        turn_id: None,
                        payload: json!({}),
                    },
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let exec_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut ui).await).expect("exec resp");
    assert!(
        exec_resp.error.is_none(),
        "exec error: {:?}",
        exec_resp.error
    );

    // 3. ExternalDocBridgePort WebSocket Binary frame roundtrip (raw Vec<u8>, no base64).
    ws_send_json(
        &mut ui,
        &JsonRpcRequest::new(
            RequestId::Number(5),
            METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
            Some(
                serde_json::to_value(DocBridgeSubscribeParams {
                    doc_id: "doc-live-1".to_string(),
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let doc_sub_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut ui).await).expect("doc sub resp");
    assert!(doc_sub_resp.error.is_none());

    let raw_update = vec![0x01, 0x00, 0xFF, 0xFE, 0x7F, 0x80, 0x42];
    let local_bin = BinaryFrame::new(
        BinaryFrameKind::DocLocalUpdate,
        "upd-1",
        "doc-live-1",
        raw_update.clone(),
    )
    .encode()
    .expect("encode local update");
    ui.send(Message::Binary(local_bin.into()))
        .await
        .expect("send DocLocalUpdate");

    // Expect DocRemoteUpdate binary frame AND JSON-RPC ack for "upd-1" (in either arrival order).
    let mut got_remote_bin: Option<BinaryFrame> = None;
    let mut got_upd_ack: Option<JsonRpcResponse> = None;
    while got_remote_bin.is_none() || got_upd_ack.is_none() {
        let next = tokio::time::timeout(Duration::from_secs(3), ui.next())
            .await
            .expect("timeout waiting for DocRemoteUpdate and ack")
            .expect("WS stream ended")
            .expect("WS error");
        match next {
            Message::Binary(bytes) => {
                got_remote_bin = Some(BinaryFrame::decode(&bytes).expect("decode BinaryFrame"));
            }
            Message::Text(txt) => {
                let parsed: JsonRpcResponse =
                    serde_json::from_str(txt.as_str()).expect("parse JsonRpcResponse");
                if parsed.id == RequestId::String("upd-1".to_string()) {
                    got_upd_ack = Some(parsed);
                }
            }
            Message::Ping(p) => {
                ui.send(Message::Pong(p)).await.expect("pong");
            }
            other => panic!("unexpected WS message: {other:?}"),
        }
    }
    let remote_bin = got_remote_bin.expect("DocRemoteUpdate binary frame");
    assert_eq!(remote_bin.kind, BinaryFrameKind::DocRemoteUpdate);
    assert_eq!(remote_bin.stream_key, "doc-live-1");
    assert_eq!(remote_bin.payload, raw_update);
    let upd_ack = got_upd_ack.expect("upd-1 ack");
    assert!(upd_ack.error.is_none());

    // Now doc-bridge/open returns DocOpenSnapshot Binary frame with the raw bytes + JSON result.
    ws_send_json(
        &mut ui,
        &JsonRpcRequest::new(
            RequestId::Number(6),
            METHOD_DOC_BRIDGE_OPEN,
            Some(
                serde_json::to_value(DocBridgeOpenParams {
                    doc_id: "doc-live-1".to_string(),
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let snap_bin = ws_recv_binary(&mut ui).await;
    assert_eq!(snap_bin.kind, BinaryFrameKind::DocOpenSnapshot);
    assert_eq!(snap_bin.payload, raw_update);

    let open_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut ui).await).expect("open resp");
    let open_res: DocBridgeOpenResult =
        serde_json::from_value(open_resp.result.expect("open result")).expect("decode");
    assert_eq!(open_res.snapshot_bytes, raw_update.len());

    // 4. Negative security tests: UiClient zero-key & cross-role isolation.
    let forbidden_requests = vec![
        (METHOD_PROFILE_SWITCH, json!({ "serverId": "evil" })),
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
        ws_send_json(&mut ui, &JsonRpcRequest::new(req_id, method, Some(params))).await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ws_recv_text_json(&mut ui).await).expect("forbidden resp");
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
    let mut expired_ui = connect_uds_ws(&sock_path).await;
    ws_send_json(
        &mut expired_ui,
        &JsonRpcRequest::new(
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
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let next = tokio::time::timeout(Duration::from_secs(2), expired_ui.next())
        .await
        .expect("close timeout");
    assert!(matches!(
        next,
        None | Some(Ok(Message::Close(_))) | Some(Err(_))
    ));

    server.shutdown().await;
}

#[tokio::test]
async fn agent_runner_scope_binding_and_privilege_isolation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("app.sock");
    let sample_file = dir.path().join("notes.txt");
    fs::write(&sample_file, b"hello lody").expect("write sample file");

    let (state, _clock) = test_server_state(dir.path(), "host-secret-runner", None);
    let server = start_uds_websocket_server(&sock_path, Arc::clone(&state)).expect("start server");

    // DesktopHost mints a session/turn-scoped runner_token + invocation_token.
    let mut host = connect_uds_ws(&sock_path).await;
    ws_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-secret-runner",
        None,
        "electron-main",
    )
    .await;
    ws_send_json(
        &mut host,
        &JsonRpcRequest::new(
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
        ),
    )
    .await;
    let mint_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host).await).expect("mint resp");
    let minted: RunnerMintTokenResult =
        serde_json::from_value(mint_resp.result.expect("runner mint")).expect("decode");

    // AgentRunner connects with runner_token + invocation_token.
    let mut runner = connect_uds_ws(&sock_path).await;
    let init = ws_handshake(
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

    // Allowed AgentRunner methods within bound scope succeed.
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
        ws_send_json(
            &mut runner,
            &JsonRpcRequest::new(req_id, method, Some(params)),
        )
        .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ws_recv_text_json(&mut runner).await).expect("allowed resp");
        assert!(
            resp.error.is_none(),
            "AgentRunner allowed call '{method}' failed: {:?}",
            resp.error
        );
    }

    // Forbidden escalations & cross-session attempts.
    let forbidden_calls = vec![
        (METHOD_PROFILE_SWITCH, json!({ "serverId": "lody-cloud" })),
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
        (METHOD_DOC_BRIDGE_OPEN, json!({ "docId": "doc-1" })),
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
        ws_send_json(
            &mut runner,
            &JsonRpcRequest::new(req_id, method, Some(params)),
        )
        .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ws_recv_text_json(&mut runner).await).expect("forbidden resp");
        let err = resp.error.unwrap_or_else(|| {
            panic!("AgentRunner must be forbidden from '{method}'");
        });
        assert_eq!(err.code, error_codes::FORBIDDEN);
    }

    // AgentRunner cannot send DocLocalUpdate Binary frames.
    let bin = BinaryFrame::new(
        BinaryFrameKind::DocLocalUpdate,
        "runner-bin-1",
        "doc-1",
        vec![9, 8, 7],
    )
    .encode()
    .expect("encode bin");
    runner
        .send(Message::Binary(bin.into()))
        .await
        .expect("send bin");
    let bin_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut runner).await).expect("bin err");
    assert_eq!(
        bin_resp.error.expect("forbidden bin").code,
        error_codes::FORBIDDEN
    );

    server.shutdown().await;
}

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

    drop(stdin);
    let status = child.wait().expect("wait child");
    assert!(status.success(), "stdio server exited with {status}");
}

#[test]
fn cli_generate_ts_and_generate_json_schema_are_deterministic_snapshots() {
    let bin = env!("CARGO_BIN_EXE_lody-app-server");
    let out_dir_a = tempfile::tempdir().expect("tempdir A");
    let out_dir_b = tempfile::tempdir().expect("tempdir B");

    let ts_stdout = Command::new(bin)
        .args(["generate-ts"])
        .output()
        .expect("run generate-ts");
    assert!(ts_stdout.status.success());
    let ts_text = String::from_utf8(ts_stdout.stdout).expect("utf8 ts");
    assert!(ts_text.contains("export type ClientRole"));
    assert!(ts_text.contains("export interface HostKekWrapParams"));
    assert!(ts_text.contains("export const E2EE_LOCAL_ONLY_METHODS"));

    let ts_dir_a = out_dir_a.path().join("ts");
    let ts_dir_b = out_dir_b.path().join("ts");
    assert!(
        Command::new(bin)
            .args(["generate-ts", "--out"])
            .arg(&ts_dir_a)
            .status()
            .expect("run generate-ts --out A")
            .success()
    );
    assert!(
        Command::new(bin)
            .args(["generate-ts", "--out"])
            .arg(&ts_dir_b)
            .status()
            .expect("run generate-ts --out B")
            .success()
    );

    for name in [
        "index.ts",
        "jsonrpc.ts",
        "handshake.ts",
        "binary.ts",
        "host.ts",
        "client.ts",
        "agent.ts",
        "methods.ts",
    ] {
        let a = fs::read_to_string(ts_dir_a.join(name)).expect("read ts A");
        let b = fs::read_to_string(ts_dir_b.join(name)).expect("read ts B");
        assert_eq!(a, b, "TS file {name} must be deterministic");
    }

    let js_stdout = Command::new(bin)
        .args(["generate-json-schema"])
        .output()
        .expect("run generate-json-schema");
    assert!(js_stdout.status.success());
    let js_doc: Value = serde_json::from_slice(&js_stdout.stdout).expect("valid JSON schema");
    assert_eq!(
        js_doc["$schema"],
        "https://json-schema.org/draft/2020-12/schema"
    );

    let js_dir_a = out_dir_a.path().join("schema");
    let js_dir_b = out_dir_b.path().join("schema");
    assert!(
        Command::new(bin)
            .args(["generate-json-schema", "--out"])
            .arg(&js_dir_a)
            .status()
            .expect("run generate-json-schema --out A")
            .success()
    );
    assert!(
        Command::new(bin)
            .args(["generate-json-schema", "--out"])
            .arg(&js_dir_b)
            .status()
            .expect("run generate-json-schema --out B")
            .success()
    );

    for name in [
        "protocol.schema.json",
        "handshake.schema.json",
        "jsonrpc.schema.json",
        "binary.schema.json",
        "host.schema.json",
        "client.schema.json",
        "agent.schema.json",
    ] {
        let a = fs::read_to_string(js_dir_a.join(name)).expect("read schema A");
        let b = fs::read_to_string(js_dir_b.join(name)).expect("read schema B");
        assert_eq!(a, b, "JSON Schema file {name} must be deterministic");
        let parsed: Value = serde_json::from_str(&a).expect("valid JSON");
        assert!(parsed.get("$schema").is_some());
    }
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
    let server = start_uds_websocket_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = connect_uds_ws(&sock_path).await;
    ws_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-timeout-sec",
        None,
        "silent-host",
    )
    .await;
    ws_send_json(
        &mut host,
        &JsonRpcRequest::new(RequestId::Number(2), METHOD_DAEMON_STATUS, Some(json!({}))),
    )
    .await;
    let status_to: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host).await).expect("status_to");
    assert!(status_to.error.is_none());

    // Host intentionally never replies -> reverse RPC times out cleanly.
    let bridge = RemoteDesktopHostBridge::new(Arc::clone(&state.coordinator));
    let err = bridge
        .auth_token(HostAuthTokenParams {
            server_id: "lody-cloud".to_string(),
            force_refresh: true,
        })
        .await
        .expect_err("expected reverse RPC timeout");
    assert_eq!(err.kind, PortErrorKind::Timeout);
    server.shutdown().await;

    // Subprocess `--host-secret-stdin` + UDS WebSocket handshake.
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

    // Wait explicitly for socket file creation without fixed sleep assumptions.
    let mut connected = None;
    for _ in 0..50 {
        if subproc_sock.exists()
            && let Ok(stream) = UnixStream::connect(&subproc_sock).await
        {
            connected = Some(stream);
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let stream = connected.expect("connect to --host-secret-stdin UDS socket");
    let (mut ws, _) = tokio_tungstenite::client_async("ws://localhost/", stream)
        .await
        .expect("WS handshake");
    let init = ws_handshake(
        &mut ws,
        ClientRole::DesktopHost,
        "stdin-secret-42",
        None,
        "electron-stdin",
    )
    .await;
    assert_eq!(init.role, ClientRole::DesktopHost);

    // Confirm stdin-secret-42 was never written to daemon.json.
    assert!(!dir.path().join("run").join("daemon.json").exists());

    child.kill().expect("kill child");
    child.wait().expect("wait child");
}

struct SmokeControlBackend {
    profile: lody_core::ServerProfile,
    auth: SmokeAuthPort,
    streams: SmokeStreamsPort,
}

struct SmokeAuthPort;

#[async_trait::async_trait]
impl lody_core::AuthAndAccessPort for SmokeAuthPort {
    async fn verify_machine_access(
        &self,
        _check: &lody_ports::MachineAccessCheck,
    ) -> lody_ports::PortResult<lody_ports::MachineAccessDecision> {
        Ok(lody_ports::MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &lody_ports::MachineId,
    ) -> lody_ports::PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> lody_ports::PortResult<Option<lody_ports::UserId>> {
        Ok(Some(lody_ports::UserId("desktop-u1".to_string())))
    }
}

struct SmokeStreamsPort;

#[async_trait::async_trait]
impl lody_core::StreamsTokenPort for SmokeStreamsPort {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::StreamsSyncToken> {
        Ok(lody_ports::StreamsSyncToken {
            token: "desktop-streams-tok".to_string(),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: 1_760_000_060_000,
        })
    }
}

impl lody_core::LodyControlBackend for SmokeControlBackend {
    fn profile(&self) -> &lody_core::ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn lody_core::AuthAndAccessPort {
        &self.auth
    }

    fn streams_tokens(&self) -> &dyn lody_core::StreamsTokenPort {
        &self.streams
    }
}

struct SmokeHostBridge;

#[async_trait::async_trait]
impl lody_client::ClientHostBridge for SmokeHostBridge {
    async fn current_auth_token(
        &self,
        _server_id: &lody_core::ServerId,
    ) -> lody_ports::PortResult<Option<String>> {
        Ok(Some("desktop-host-tok".to_string()))
    }
}

#[tokio::test]
async fn lody_client_runtime_integrates_into_app_server_ports_smoke() {
    use base64::Engine as _;
    use lody_app_server::build_server_state_with_ports;
    use lody_app_server::ports::{AppServerPorts, DefaultHostControlPort, StubAgentRunnerPort};
    use lody_client::{LodyClientPort, LodyClientRuntime};
    use lody_core::{
        BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile, WellKnownDiscoveryDoc,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, RpcResult, ServerMessage, TxId, WireValue,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    let (client_io, server_io) = duplex(64 * 1024);
    let repo_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let mut len_buf = [0u8; 4];
        let mut tx = 1u64;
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
                    bytes_b64: base64::engine::general_purpose::STANDARD.encode([0x10, 0x20, 0x30]),
                },
                ClientRequest::FlockSubscribeChanges { .. }
                | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                    sub_id: tx,
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    snapshot: WireValue::default(),
                },
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    entries: Vec::new(),
                },
                ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(0),
                    page: FlockReadPage {
                        entries: Vec::new(),
                        cursor: None,
                        eof: true,
                        examined_rows: 0,
                        examined_bytes: 0,
                    },
                },
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg)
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
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-app-server-smoke".to_string(),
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
    };

    let client_port: Arc<dyn LodyClientPort> = Arc::new(LodyClientRuntime::with_plaintext_stub(
        repo_client,
        Arc::new(SmokeControlBackend {
            profile,
            auth: SmokeAuthPort,
            streams: SmokeStreamsPort,
        }),
        Arc::new(SmokeHostBridge),
        clock.clone(),
    ));

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("client-runtime.sock");
    let host_control = Arc::new(DefaultHostControlPort::new(
        dir.path().to_path_buf(),
        Arc::clone(&client_port),
    ));
    let agent_port = Arc::new(StubAgentRunnerPort::new(dir.path().to_path_buf()));
    let ports = Arc::new(AppServerPorts {
        client_port,
        host_control,
        agent_port,
        clock,
        ids,
    });
    let state = build_server_state_with_ports(
        "host-sec".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build server state with LodyClientRuntime");
    let server = start_uds_websocket_server(&sock_path, state).expect("start server");

    let mut host = connect_uds_ws(&sock_path).await;
    ws_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-sec",
        None,
        "desktop-host",
    )
    .await;
    ws_send_json(
        &mut host,
        &JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_DAEMON_START,
            Some(
                serde_json::to_value(DaemonStartParams {
                    workspace_id: None,
                    read_only_offline: true,
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let start_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host).await).expect("start resp");
    assert!(start_resp.error.is_none());

    ws_send_json(
        &mut host,
        &JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_UI_MINT_TOKEN,
            Some(
                serde_json::to_value(UiMintTokenParams {
                    window_label: Some("smoke-window".to_string()),
                    ttl_ms: Some(60_000),
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let mint_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut host).await).expect("mint resp");
    let minted: UiMintTokenResult =
        serde_json::from_value(mint_resp.result.expect("mint result")).expect("decode");

    let mut ui = connect_uds_ws(&sock_path).await;
    ws_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "ui-smoke",
    )
    .await;

    ws_send_json(
        &mut ui,
        &JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_CLIENT_EXECUTE,
            Some(
                serde_json::to_value(ClientExecuteParams {
                    command: ClientCommandDto::Workspace {
                        action: "pin_security_mode".to_string(),
                        workspace_id: Some(WorkspaceId("ws-desktop".to_string())),
                        payload: json!({ "mode": "plaintext" }),
                    },
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let pin_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut ui).await).expect("pin resp");
    assert!(pin_resp.error.is_none(), "pin error: {:?}", pin_resp.error);

    ws_send_json(
        &mut ui,
        &JsonRpcRequest::new(
            RequestId::Number(3),
            METHOD_CLIENT_EXECUTE,
            Some(
                serde_json::to_value(ClientExecuteParams {
                    command: ClientCommandDto::Workspace {
                        action: "set_active".to_string(),
                        workspace_id: Some(WorkspaceId("ws-desktop".to_string())),
                        payload: json!({}),
                    },
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let active_resp: JsonRpcResponse =
        serde_json::from_value(ws_recv_text_json(&mut ui).await).expect("active resp");
    assert!(active_resp.error.is_none());

    ws_send_json(
        &mut ui,
        &JsonRpcRequest::new(
            RequestId::Number(4),
            METHOD_DOC_BRIDGE_OPEN,
            Some(
                serde_json::to_value(DocBridgeOpenParams {
                    doc_id: "today-u1-2026-12-11".to_string(),
                })
                .expect("serialize"),
            ),
        ),
    )
    .await;
    let mut got_bin = false;
    let mut got_open_ok = false;
    while !got_bin || !got_open_ok {
        match ui.next().await.expect("ws msg").expect("ws ok") {
            Message::Binary(bytes) => {
                let frame = BinaryFrame::decode(&bytes).expect("decode BinaryFrame");
                assert_eq!(frame.kind, BinaryFrameKind::DocOpenSnapshot);
                assert_eq!(frame.payload, vec![0x10, 0x20, 0x30]);
                got_bin = true;
            }
            Message::Text(txt) => {
                let resp: JsonRpcResponse = serde_json::from_str(txt.as_str()).expect("json resp");
                assert!(resp.error.is_none());
                got_open_ok = true;
            }
            _ => {}
        }
    }

    server.shutdown().await;
    repo_task.abort();
}
