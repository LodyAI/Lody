#![forbid(unsafe_code)]

use lody_app_protocol::{
    APP_PROTOCOL_VERSION, CasBlobRef, ClientCommandDto, ClientExecuteParams, ClientRole,
    DaemonStartParams, DaemonStatusResult, FileResolveLocalParams, HostAuthTokenParams,
    HostKekUnwrapParams, HostKekWrapParams, HostPasskeyAssertParams, HostPreemptedNotification,
    HybridFrameHeader, InitializeParams, InitializeResult, InitializedNotification,
    JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, MAX_WIRE_FRAME_PAYLOAD_BYTES,
    METHOD_CLIENT_EXECUTE, METHOD_DAEMON_START, METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP,
    METHOD_DESKTOP_WORKSPACE_EVENT, METHOD_FILE_RESOLVE_LOCAL, METHOD_HOST_AUTH_TOKEN,
    METHOD_HOST_KEK_UNWRAP, METHOD_HOST_KEK_WRAP, METHOD_HOST_PASSKEY_ASSERT,
    METHOD_HOST_PREEMPTED, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_MACHINE_RPC,
    METHOD_MCP_CALL_TOOL, METHOD_MCP_LIST_TOOLS, METHOD_PREVIEW_ENDPOINT_REPORT,
    METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_STATUS, METHOD_PROFILE_SWITCH,
    METHOD_RUNNER_MINT_TOKEN, METHOD_SERVER_SHUTDOWN, METHOD_SESSION_CALL_TOOL,
    METHOD_UI_MINT_TOKEN, MachineRpcParams, McpCallToolParams, McpListToolsParams,
    OUTBOUND_BYTE_BUDGET_BYTES, PreviewEndpointReportParams, PreviewEndpointRevokeParams,
    PreviewEndpointStatusParams, ProfileSwitchParams, ReassembledWireMessage, RequestId,
    RunnerMintTokenParams, RunnerMintTokenResult, ServerShutdownDisposition, ServerShutdownParams,
    ServerShutdownReason, ServerShutdownResult, SessionCallToolParams, UiMintTokenParams,
    UiMintTokenResult, WIRE_FLAG_CAS_REF, WIRE_FLAG_FIN, WireFrame, WireFrameKind,
    WireFrameReassembler, WirePriority, error_codes, split_into_wire_chunks,
};
use lody_app_server::lock::ERROR_CODE_LOCKED_SAME_OR_NEWER;
use lody_app_server::ports::{
    AppServerPorts, DefaultHostControlPort, RemoteDesktopHostBridge, StubAgentRunnerPort,
    StubLodyClientPort,
};
use lody_app_server::queue::{
    OutboundEnqueueError, OutboundMessageSpec, OutboundQueue, OutboundQueueConfig,
};
use lody_app_server::router::AppServerState;
use lody_app_server::transport::{
    AppServerEndpointMetadata, serve_ndjson_stream, start_uds_server,
};
use lody_app_server::{APP_SERVER_VERSION, build_default_server_state};
use lody_client::LodyClientPort;
use lody_ports::{PortErrorKind, SequentialIdGenerator, VirtualClock, WorkspaceId};
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader as TokioBufReader};
use tokio::net::UnixStream;

struct RawPipeClient {
    stream: UnixStream,
    buf: Vec<u8>,
    reassembler: WireFrameReassembler,
    next_seq: u32,
    last_ack: u32,
}

impl RawPipeClient {
    async fn connect(socket_path: &std::path::Path) -> Self {
        let stream = UnixStream::connect(socket_path)
            .await
            .expect("connect to UDS socket");
        Self {
            stream,
            buf: Vec::with_capacity(8192),
            reassembler: WireFrameReassembler::new(),
            next_seq: 0,
            last_ack: 0,
        }
    }

    fn alloc_seq(&mut self) -> u32 {
        self.next_seq += 1;
        self.next_seq
    }

    async fn send_frame(&mut self, frame: &WireFrame) {
        let encoded = frame.encode().expect("encode wire frame");
        self.stream
            .write_all(&encoded)
            .await
            .expect("write wire frame");
        self.stream.flush().await.expect("flush wire frame");
    }

    async fn send_json<T: serde::Serialize>(&mut self, value: &T) {
        let payload = serde_json::to_vec(value).expect("serialize JSON-RPC frame");
        let seq = self.alloc_seq();
        let ack = self.last_ack;
        let chunks =
            split_into_wire_chunks(WireFrameKind::RpcJson, 0, 1, ack, None, &payload, || seq)
                .expect("chunk json");
        for chunk in chunks {
            self.send_frame(&chunk).await;
        }
    }

    async fn send_ack(&mut self, ack_id: u32) {
        let frame = WireFrame::control(WireFrameKind::Ack, ack_id, None).expect("ack frame");
        self.send_frame(&frame).await;
    }

    async fn send_close(&mut self) {
        let frame = WireFrame::control(WireFrameKind::Close, self.last_ack, None).expect("close");
        self.send_frame(&frame).await;
    }

    async fn recv_raw_wire_frame(&mut self) -> Option<WireFrame> {
        let mut scratch = [0u8; 16 * 1024];
        loop {
            if let Some((frame, consumed)) =
                WireFrame::try_decode_prefix(&self.buf).expect("decode wire prefix")
            {
                self.buf.drain(..consumed);
                if frame.seq_id > self.last_ack {
                    self.last_ack = frame.seq_id;
                }
                return Some(frame);
            }
            let n = tokio::time::timeout(Duration::from_secs(3), self.stream.read(&mut scratch))
                .await
                .expect("timeout reading raw wire frame")
                .expect("read UDS stream");
            if n == 0 {
                return None;
            }
            self.buf.extend_from_slice(&scratch[..n]);
        }
    }

    async fn recv_message(&mut self) -> Option<ReassembledWireMessage> {
        loop {
            let frame = self.recv_raw_wire_frame().await?;
            if let Some(msg) = self.reassembler.push(frame).expect("reassemble wire frame") {
                return Some(msg);
            }
        }
    }

    async fn recv_text_json(&mut self) -> Value {
        loop {
            let msg = self
                .recv_message()
                .await
                .expect("pipe closed unexpectedly while expecting JSON frame");
            match msg.kind {
                WireFrameKind::RpcJson => {
                    return serde_json::from_slice(&msg.payload).expect("parse JSON-RPC payload");
                }
                WireFrameKind::Ping => {
                    let pong =
                        WireFrame::control(WireFrameKind::Pong, self.last_ack, None).expect("pong");
                    self.send_frame(&pong).await;
                }
                other => panic!("expected RpcJson frame, got {other:?}"),
            }
        }
    }
}

async fn pipe_handshake(
    client: &mut RawPipeClient,
    role: ClientRole,
    token: &str,
    invocation_token: Option<&str>,
    instance_id: &str,
) -> InitializeResult {
    pipe_handshake_with_opts(
        client,
        role,
        token,
        invocation_token,
        instance_id,
        vec!["raw-pipe-v1".to_string(), "cas-refs".to_string()],
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn pipe_handshake_with_opts(
    client: &mut RawPipeClient,
    role: ClientRole,
    token: &str,
    invocation_token: Option<&str>,
    instance_id: &str,
    capabilities: Vec<String>,
    resume_connection_id: Option<String>,
    last_ack_id: Option<u32>,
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
                capabilities,
                client_name: Some("test-client".to_string()),
                client_version: Some("0.1.0".to_string()),
                resume_connection_id,
                last_ack_id,
            })
            .expect("serialize InitializeParams"),
        ),
    );
    client.send_json(&init_req).await;
    let resp_val = client.recv_text_json().await;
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
    client.send_json(&done_note).await;
    init_result
}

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
        ))
        .await;
    let profile_resp: JsonRpcResponse =
        serde_json::from_value(host_b.recv_text_json().await).expect("profile resp");
    assert!(profile_resp.error.is_none());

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
    assert!(ts_text.contains("export const APP_SERVER_UI_FORBIDDEN_METHODS"));
    assert!(ts_text.contains("export function encodeWireFrame"));
    assert!(ts_text.contains("export class WireFrameReassembler"));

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
        "wire.ts",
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
        "wire.schema.json",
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
async fn anti_hol_p0_preempts_p2_chunked_snapshot_stream() {
    // Verify OutboundQueue schedules P0 frames strictly ahead of queued P2 64 KiB chunks.
    let queue = OutboundQueue::new(OutboundQueueConfig::default());
    let big_snapshot = vec![0x5Au8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 8]; // 512 KiB -> 8 P2 chunks
    queue
        .try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocOpenSnapshot,
            base_flags: 0,
            stream_id: Some(9),
            header: Some(HybridFrameHeader {
                stream_key: Some("doc-big".to_string()),
                ..HybridFrameHeader::default()
            }),
            payload: &big_snapshot,
            record_in_replay: true,
            cas_lease: None,
        })
        .expect("enqueue P2 chunks");
    assert_eq!(queue.queued_messages(), 8);

    // Pop first P2 chunk (simulating in-flight chunk 0 on the wire).
    let (first, _, _) = queue.pop_next_action().expect("first P2 chunk");
    match first {
        lody_app_server::queue::QueuedOutboundAction::Wire(f) => {
            assert_eq!(f.kind, WireFrameKind::DocOpenSnapshot);
            assert_eq!(f.flags & WIRE_FLAG_FIN, 0);
        }
        other => panic!("expected Wire chunk 0, got {other:?}"),
    }

    // Now inject a P0 Ping AND a P0 Cancel/Stop JSON-RPC response while 7 P2 chunks remain!
    queue.enqueue_control_p0(WireFrameKind::Ping, None);
    queue.enqueue_json_response(
        WirePriority::P0,
        &JsonRpcResponse::ok(
            RequestId::String("cancel-1".to_string()),
            json!({ "stopped": true }),
        ),
    );

    let (p0_first, _, _) = queue.pop_next_action().expect("P0 Ping");
    let (p0_second, _, _) = queue.pop_next_action().expect("P0 Cancel");
    match p0_first {
        lody_app_server::queue::QueuedOutboundAction::Wire(f) => {
            assert_eq!(f.kind, WireFrameKind::Ping);
        }
        other => panic!("expected P0 Ping ahead of P2, got {other:?}"),
    }
    match p0_second {
        lody_app_server::queue::QueuedOutboundAction::Wire(f) => {
            assert_eq!(f.kind, WireFrameKind::RpcJson);
        }
        other => panic!("expected P0 Cancel ahead of P2, got {other:?}"),
    }

    // Also verify end-to-end over a real UDS socket: P2 response chunks + P0 Ping/Pong.
    struct LargeMcpAgentPort {
        inner: StubAgentRunnerPort,
        payload_bytes: usize,
    }
    #[async_trait::async_trait]
    impl lody_app_server::ports::AgentRunnerPort for LargeMcpAgentPort {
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
                content: json!({ "blob": "A".repeat(self.payload_bytes) }),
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

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("hol.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(clock.clone()));
    let large_len = MAX_WIRE_FRAME_PAYLOAD_BYTES * 6 + 500;
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(LargeMcpAgentPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
            payload_bytes: large_len,
        }),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-hol".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build state");

    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(&mut host, ClientRole::DesktopHost, "host-hol", None, "host").await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_RUNNER_MINT_TOKEN,
        Some(json!({ "workspaceId": "ws-hol", "sessionId": "s-hol", "turnId": "t-hol" })),
    ))
    .await;
    let mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    let mut runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake_with_opts(
        &mut runner,
        ClientRole::AgentRunner,
        &mint.runner_token,
        mint.invocation_token.as_deref(),
        "runner-hol",
        vec!["raw-pipe-v1".to_string()],
        None,
        None,
    )
    .await;

    // Trigger P2 >384 KiB chunked RpcJson reply and immediately send P0 Ping.
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_MCP_CALL_TOOL,
            Some(json!({ "toolName": "big" })),
        ))
        .await;
    let ping = WireFrame::control(WireFrameKind::Ping, runner.last_ack, None).expect("ping");
    runner.send_frame(&ping).await;

    let mut saw_pong = false;
    let mut reply_blob_len = None;
    while !saw_pong || reply_blob_len.is_none() {
        let raw = runner.recv_raw_wire_frame().await.expect("raw frame");
        if raw.kind == WireFrameKind::Pong {
            saw_pong = true;
        }
        if let Some(msg) = runner.reassembler.push(raw).expect("reassemble") {
            match msg.kind {
                WireFrameKind::RpcJson => {
                    let resp: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("resp");
                    if resp.id == RequestId::Number(10) {
                        assert!(resp.error.is_none());
                        let res: lody_app_protocol::McpCallToolResult =
                            serde_json::from_value(resp.result.expect("res")).expect("decode");
                        reply_blob_len = res.content["blob"].as_str().map(str::len);
                    }
                }
                WireFrameKind::Pong => saw_pong = true,
                other => panic!("unexpected {other:?}"),
            }
        }
    }
    assert_eq!(reply_blob_len, Some(large_len));

    server.shutdown().await;
}

#[tokio::test]
async fn outbound_16mib_budget_triggers_busy_32001_without_oom() {
    // 1. Verify default 16 MiB byte budget fails fast with -32001 Busy without unbounded growth.
    assert_eq!(
        OutboundQueueConfig::default().max_bytes,
        OUTBOUND_BYTE_BUDGET_BYTES
    );
    assert_eq!(OUTBOUND_BYTE_BUDGET_BYTES, 16 * 1024 * 1024);

    let queue = OutboundQueue::new(OutboundQueueConfig::default());
    let chunk_1m = vec![0x33u8; 1024 * 1024]; // 1 MiB logical (~1,048,864 wire bytes across 16 chunks)
    let mut accepted = 0usize;
    let mut saw_busy = None;
    for i in 0..20 {
        match queue.try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocRemoteUpdate,
            base_flags: 0,
            stream_id: Some((i + 1) as u16),
            header: None,
            payload: &chunk_1m,
            record_in_replay: false,
            cas_lease: None,
        }) {
            Ok(()) => accepted += 1,
            Err(OutboundEnqueueError::Busy(busy)) => {
                saw_busy = Some(busy);
                break;
            }
            Err(OutboundEnqueueError::PayloadTooLarge(other)) => {
                panic!("1 MiB message should not exceed 16 MiB single-message ceiling: {other:?}")
            }
        }
    }
    assert!((15..=16).contains(&accepted), "accepted={accepted}");
    let busy_err = saw_busy.expect("16 MiB budget must trigger Busy overload");
    assert!(queue.queued_bytes() <= OUTBOUND_BYTE_BUDGET_BYTES);
    assert!(busy_err.queued_bytes <= OUTBOUND_BYTE_BUDGET_BYTES);

    // 2. Real slow-consumer UDS socket test: client stops reading while server pushes responses
    // past the 16 MiB budget -> fails fast with -32001 Busy and never OOMs.
    struct OneMibMcpPort {
        inner: StubAgentRunnerPort,
        blob: String,
    }
    #[async_trait::async_trait]
    impl lody_app_server::ports::AgentRunnerPort for OneMibMcpPort {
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
                content: json!({ "blob": self.blob }),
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

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("budget.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(clock.clone()));
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(OneMibMcpPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
            blob: "M".repeat(1024 * 1024),
        }),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-budget".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-budget",
        None,
        "host",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_RUNNER_MINT_TOKEN,
        Some(json!({ "workspaceId": "ws-budget", "sessionId": "s-budget", "turnId": "t-budget" })),
    ))
    .await;
    let mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    let mut slow_client = RawPipeClient::connect(&sock_path).await;
    pipe_handshake_with_opts(
        &mut slow_client,
        ClientRole::AgentRunner,
        &mint.runner_token,
        mint.invocation_token.as_deref(),
        "slow-runner",
        vec!["raw-pipe-v1".to_string()],
        None,
        None,
    )
    .await;

    // Issue 20 x 1 MiB RPC calls WITHOUT reading from `slow_client` (> 16 MiB budget).
    for id in 10..30i64 {
        slow_client
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(id),
                METHOD_MCP_CALL_TOOL,
                Some(json!({ "toolName": "one-mib" })),
            ))
            .await;
    }

    let mut saw_busy_code = false;
    for _ in 0..64 {
        let Some(msg) = slow_client.recv_message().await else {
            break;
        };
        if msg.kind == WireFrameKind::RpcJson {
            let val: Value = serde_json::from_slice(&msg.payload).expect("json");
            if (val.get("method").and_then(Value::as_str) == Some("server/overloaded")
                && val["params"]["code"].as_i64() == Some(error_codes::BUSY))
                || val["error"]["code"].as_i64() == Some(error_codes::BUSY)
            {
                saw_busy_code = true;
                break;
            }
        }
    }
    assert!(
        saw_busy_code,
        "slow consumer must receive -32001 BUSY on >16 MiB outbound overload"
    );

    server.shutdown().await;
}

#[tokio::test]
async fn disconnect_and_reconnect_replay_replays_unacked_frames_losslessly() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("replay.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(clock.clone()));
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
        "host-replay".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-replay",
        None,
        "host",
    )
    .await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_RUNNER_MINT_TOKEN,
        Some(json!({ "workspaceId": "ws-replay", "sessionId": "s-replay", "turnId": "t-replay" })),
    ))
    .await;
    let mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    // Connection 1: receive and ack responses 1..=2, then observe responses 3..=5
    // WITHOUT acking them before abruptly dropping the UDS socket.
    let mut runner1 = RawPipeClient::connect(&sock_path).await;
    let init1 = pipe_handshake(
        &mut runner1,
        ClientRole::AgentRunner,
        &mint.runner_token,
        mint.invocation_token.as_deref(),
        "runner-replay-1",
    )
    .await;
    let conn_id = init1.assigned_connection_id.clone();

    for req_id in [10i64, 11i64] {
        runner1
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(req_id),
                METHOD_MCP_LIST_TOOLS,
                Some(json!({})),
            ))
            .await;
    }
    let m1 = runner1.recv_message().await.expect("m1");
    let m2 = runner1.recv_message().await.expect("m2");
    assert_eq!(m1.kind, WireFrameKind::RpcJson);
    assert_eq!(m2.kind, WireFrameKind::RpcJson);
    let acked_seq = m2.seq_id;
    runner1.send_ack(acked_seq).await;

    // Deterministic barrier: Ping/Pong ensures the server processed Ack(acked_seq) before #3..#5.
    runner1
        .send_frame(&WireFrame::control(WireFrameKind::Ping, acked_seq, None).expect("ping"))
        .await;
    let pong = runner1.recv_message().await.expect("pong");
    assert_eq!(pong.kind, WireFrameKind::Pong);

    for req_id in [12i64, 13i64, 14i64] {
        runner1
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(req_id),
                METHOD_MCP_CALL_TOOL,
                Some(json!({ "toolName": format!("tool-{req_id}") })),
            ))
            .await;
    }
    let m3 = runner1.recv_message().await.expect("m3");
    let m4 = runner1.recv_message().await.expect("m4");
    let m5 = runner1.recv_message().await.expect("m5");
    assert_eq!(m3.kind, WireFrameKind::RpcJson);
    assert_eq!(m4.kind, WireFrameKind::RpcJson);
    assert_eq!(m5.kind, WireFrameKind::RpcJson);
    drop(runner1); // Abrupt UDS disconnect without WireFrameKind::Close!

    // Wait deterministically until server retains `conn_id` in ReplayRegistry.
    let mut retained_ready = false;
    for _ in 0..100 {
        if state.replays.contains(&conn_id) {
            retained_ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(
        retained_ready,
        "server must retain replay slot on abrupt UDS drop"
    );

    // Reconnecting with mismatched instance_id must fail closed (Forbidden).
    let mut bad_resume = RawPipeClient::connect(&sock_path).await;
    bad_resume
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::AgentRunner,
                    token: mint.runner_token.clone(),
                    client_instance_id: "wrong-instance".to_string(),
                    invocation_token: mint.invocation_token.clone(),
                    capabilities: vec![],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: Some(conn_id.clone()),
                    last_ack_id: Some(acked_seq),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let bad_resp: JsonRpcResponse =
        serde_json::from_value(bad_resume.recv_text_json().await).expect("bad resume resp");
    assert_eq!(
        bad_resp.error.expect("mismatch error").code,
        error_codes::FORBIDDEN
    );
    drop(bad_resume);

    // Reconnect with matching role + client_instance_id + last_ack_id = acked_seq!
    let mut runner2 = RawPipeClient::connect(&sock_path).await;
    let init2 = pipe_handshake_with_opts(
        &mut runner2,
        ClientRole::AgentRunner,
        &mint.runner_token,
        mint.invocation_token.as_deref(),
        "runner-replay-1",
        vec!["raw-pipe-v1".to_string()],
        Some(conn_id.clone()),
        Some(acked_seq),
    )
    .await;
    assert!(init2.resumed);
    assert_eq!(init2.assigned_connection_id, conn_id);
    assert_eq!(init2.replayed_frames, 3);

    let r3 = runner2.recv_message().await.expect("r3");
    let r4 = runner2.recv_message().await.expect("r4");
    let r5 = runner2.recv_message().await.expect("r5");
    for (msg, expected_id) in [(&r3, 12i64), (&r4, 13i64), (&r5, 14i64)] {
        assert_eq!(msg.kind, WireFrameKind::RpcJson);
        let parsed: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("replayed json");
        assert_eq!(parsed.id, RequestId::Number(expected_id));
    }
    assert!(r3.seq_id > acked_seq && r4.seq_id > r3.seq_id && r5.seq_id > r4.seq_id);

    // Explicit WireFrameKind::Close discards replay slot -> subsequent resume fails Conflict.
    runner2.send_close().await;
    let server_close = runner2.recv_message().await;
    assert!(
        server_close.is_none()
            || server_close
                .as_ref()
                .is_some_and(|m| m.kind == WireFrameKind::Close)
    );
    drop(runner2);

    let mut after_close = RawPipeClient::connect(&sock_path).await;
    after_close
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::AgentRunner,
                    token: mint.runner_token,
                    client_instance_id: "runner-replay-1".to_string(),
                    invocation_token: mint.invocation_token,
                    capabilities: vec![],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: Some(conn_id),
                    last_ack_id: Some(r5.seq_id),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let after_resp: JsonRpcResponse =
        serde_json::from_value(after_close.recv_text_json().await).expect("after close resp");
    assert_eq!(
        after_resp.error.expect("expired slot").code,
        error_codes::CONFLICT
    );

    server.shutdown().await;
}

#[tokio::test]
async fn cas_0600_blob_ref_verifies_sha256_and_rejects_tampering_and_traversal() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("cas.sock");
    let (state, _clock) = test_server_state(dir.path(), "host-cas", None);
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(&mut host, ClientRole::DesktopHost, "host-cas", None, "host").await;
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_UI_MINT_TOKEN,
        Some(json!({})),
    ))
    .await;
    let mint: UiMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-cas",
    )
    .await;

    // 1. Write > 1 MiB blob into 0600 CAS store and verify permissions.
    let big_blob: Vec<u8> = (0..(1024 * 1024 + 4096)).map(|i| (i % 251) as u8).collect();
    let cas_ref = state.cas.write_blob(&big_blob).expect("write CAS blob");
    assert_eq!(cas_ref.byte_length, big_blob.len() as u64);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&cas_ref.path)
            .expect("stat CAS file")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "CAS blob must enforce 0600 permissions");
    }

    // 2. Submit EncryptedAttachmentChunk via WIRE_FLAG_CAS_REF (empty inline payload).
    let seq_upd = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::EncryptedAttachmentChunk,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_upd,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-upd-1".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("att-cas-1".to_string()),
            cas_ref: Some(cas_ref.clone()),
            ..HybridFrameHeader::default()
        }),
        payload: Vec::new(),
    })
    .await;
    let upd_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("cas upd resp");
    assert!(
        upd_resp.error.is_none(),
        "CAS attachment failed: {:?}",
        upd_resp.error
    );
    assert_eq!(
        upd_resp
            .result
            .as_ref()
            .and_then(|r| r["acceptedBytes"].as_u64()),
        Some(big_blob.len() as u64)
    );

    // 3. Retired DocLocalUpdate with CAS ref is rejected with FORBIDDEN.
    let seq_retired = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::DocLocalUpdate,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_retired,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-retired".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("doc-cas-1".to_string()),
            cas_ref: Some(cas_ref.clone()),
            ..HybridFrameHeader::default()
        }),
        payload: Vec::new(),
    })
    .await;
    let retired_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("retired cas resp");
    assert_eq!(
        retired_resp.error.expect("retired frame must fail").code,
        error_codes::FORBIDDEN
    );

    // 4. Negative security tests: traversal, outside path, symlink escape, bad permissions, sha256 tamper.
    // 4a. Path traversal (`..`) rejected.
    let seq_trav = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::EncryptedAttachmentChunk,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_trav,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-trav".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("doc-cas-1".to_string()),
            cas_ref: Some(CasBlobRef {
                path: format!("{}/../../etc/passwd", state.cas.canonical_root().display()),
                sha256: "a".repeat(64),
                byte_length: 10,
            }),
            ..HybridFrameHeader::default()
        }),
        payload: Vec::new(),
    })
    .await;
    let trav_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("trav resp");
    assert_eq!(
        trav_resp.error.expect("traversal must fail").code,
        error_codes::FORBIDDEN
    );

    // 4b. File outside authorized CAS dir rejected.
    let outside_file = dir.path().join("outside.bin");
    fs::write(&outside_file, b"outside").expect("write outside");
    let outside_err = state
        .cas
        .read_verified_blob(&CasBlobRef {
            path: outside_file.to_string_lossy().into_owned(),
            sha256: "0".repeat(64),
            byte_length: 7,
        })
        .expect_err("outside path must be rejected");
    assert_eq!(outside_err.kind, PortErrorKind::Forbidden);

    // 4b-bis. Symlink inside CAS dir pointing outside rejected.
    #[cfg(unix)]
    {
        let symlink_path = state.cas.canonical_root().join("escape.blob");
        std::os::unix::fs::symlink(&outside_file, &symlink_path).expect("create symlink");
        let sym_err = state
            .cas
            .read_verified_blob(&CasBlobRef {
                path: symlink_path.to_string_lossy().into_owned(),
                sha256: "0".repeat(64),
                byte_length: 7,
            })
            .expect_err("symlink inside CAS dir must be rejected");
        assert_eq!(sym_err.kind, PortErrorKind::Forbidden);
    }

    // 4c. Over-permissive 0644 file inside CAS dir rejected on Unix.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let bad_perm_ref = state.cas.write_blob(b"perm-test").expect("write perm blob");
        fs::set_permissions(&bad_perm_ref.path, fs::Permissions::from_mode(0o644))
            .expect("chmod 0644");
        let perm_err = state
            .cas
            .read_verified_blob(&bad_perm_ref)
            .expect_err("0644 CAS file must be rejected");
        assert_eq!(perm_err.kind, PortErrorKind::Forbidden);
    }

    // 4d. Tampered sha256 / content rejected.
    let tamper_ref = state
        .cas
        .write_blob(b"original-data")
        .expect("write tamper blob");
    fs::write(&tamper_ref.path, b"tampered-data").expect("overwrite same length");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tamper_ref.path, fs::Permissions::from_mode(0o600))
            .expect("chmod 0600");
    }
    let seq_tamper = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::EncryptedAttachmentChunk,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_tamper,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-tamper".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("att-cas-1".to_string()),
            cas_ref: Some(tamper_ref),
            ..HybridFrameHeader::default()
        }),
        payload: Vec::new(),
    })
    .await;
    let tamper_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("tamper resp");
    assert_eq!(
        tamper_resp.error.expect("tamper must fail").code,
        error_codes::INVALID_PARAMS
    );

    server.shutdown().await;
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
    use lody_app_server::build_server_state_with_data_dir_and_ports;
    use lody_client::LodyClientRuntime;
    use lody_core::{
        BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile, WellKnownDiscoveryDoc,
    };
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, RpcResult, ServerMessage, TxId, WireValue,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use tokio::io::duplex;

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
                ClientRequest::SyncNamespace { .. } | ClientRequest::SyncRooms { .. } => {
                    RpcResult::SyncReport {
                        tx_id: TxId(tx),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
                    receiving_held: false,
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
    let state = build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-sec".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build server state with LodyClientRuntime");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-sec",
        None,
        "desktop-host",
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
            .expect("serialize"),
        ),
    ))
    .await;
    let start_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("start resp");
    assert!(start_resp.error.is_none());

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(10),
        METHOD_UI_MINT_TOKEN,
        Some(
            serde_json::to_value(UiMintTokenParams {
                window_label: Some("smoke-window".to_string()),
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

    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "ui-smoke",
    )
    .await;

    let state_port = state.ports.client_port.clone();
    state_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(WorkspaceId("ws-desktop".to_string())),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext mode");
    state_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(WorkspaceId("ws-desktop".to_string())),
            payload: json!({}),
        })
        .await
        .expect("set active workspace");

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "available".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": "ws-desktop" }),
                },
            })
            .expect("serialize"),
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
        RequestId::Number(4),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "openDoc".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": "ws-desktop",
                        "docId": "today-u1-2026-12-11",
                        "observationId": "11111111-1111-4111-8111-111111111111"
                    }),
                },
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let mut got_doc_event = false;
    let mut got_open_ok = false;
    while !got_doc_event || !got_open_ok {
        let val = ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            if val["params"]["channel"].as_str() == Some("doc") {
                assert_eq!(
                    val["params"]["payload"]["event"]["file"]["$bytes"].as_str(),
                    Some(
                        base64::engine::general_purpose::STANDARD
                            .encode([0x10, 0x20, 0x30])
                            .as_str()
                    )
                );
                got_doc_event = true;
            }
            continue;
        }
        let resp: JsonRpcResponse = serde_json::from_value(val).expect("json resp");
        assert!(resp.error.is_none(), "openDoc err: {:?}", resp.error);
        got_open_ok = true;
    }

    server.shutdown().await;
    repo_task.abort();
}

#[tokio::test]
async fn assembled_four_layer_agent_subsystem_toggle_and_t10_sorbet_gateway_e2e() {
    use base64::Engine as _;
    use lody_agent::{
        SorbetAvailableModel, SorbetControlCommand, SorbetControlPort, SorbetControlResult,
        SorbetCredentialSummary, SorbetCustomProvider, SorbetHostSettings, SorbetStoreMirror,
        StoreMirrorSink, StoreMirrorSubscription,
    };
    use lody_app::RemoteE2eeRpcEnvelope;
    use lody_app_server::{
        AgentSubsystemStatusResult, AppServerAssemblyConfig, DaemonSubsystemConfig,
        METHOD_AGENT_SUBSYSTEM_DISABLE, METHOD_AGENT_SUBSYSTEM_ENABLE,
        METHOD_AGENT_SUBSYSTEM_STATUS, build_assembled_server_state,
    };
    use lody_core::{
        ExecutionIntentSubject, IntentKind, RpcSecretRecipientV2, canonical_intent_digest,
        encrypt_rpc_secret_v2,
    };
    use lody_engine::LoroEngineHub;
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, MachineId, PortResult, UserId};
    use lody_runtime::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
        sorbet_rpc_secret_context,
    };
    use loro_e2ee::loro_e2ee_core::ProtocolProfile;
    use loro_e2ee::loro_e2ee_core::pq_sig::{
        derive_control_public_key, derive_device_id, derive_device_p384_key, ed25519_public_key,
    };
    use loro_e2ee::loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, RpcResult, ServerMessage, TxId, WireValue,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use std::sync::Mutex as StdMutex;
    use tokio::io::duplex;
    use zeroize::Zeroizing;

    #[derive(Default)]
    struct TestSorbetControl {
        commands: StdMutex<Vec<SorbetControlCommand>>,
        mirror: StdMutex<Option<SorbetStoreMirror>>,
        sinks: StdMutex<Vec<Arc<dyn StoreMirrorSink>>>,
    }

    #[async_trait::async_trait]
    impl SorbetControlPort for TestSorbetControl {
        async fn execute(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
            self.commands
                .lock()
                .expect("cmd lock")
                .push(command.clone());
            match command {
                SorbetControlCommand::ProvidersCreate { provider } => {
                    let created = SorbetCustomProvider {
                        id: "custom-proxy-1".to_string(),
                        name: provider.name,
                        protocol: provider.protocol,
                        base_url: provider.base_url,
                        auth_mode: provider.auth_mode,
                        kind: provider.kind,
                        preset_id: provider.preset_id,
                        models: provider.models,
                    };
                    let snapshot = SorbetStoreMirror {
                        credentials: vec![SorbetCredentialSummary {
                            provider_id: "custom-proxy-1".to_string(),
                            credential_type: "api_key".to_string(),
                        }],
                        providers: vec![created.clone()],
                        models: vec![SorbetAvailableModel {
                            selector: "custom-proxy-1/gpt-5".to_string(),
                            provider_id: "custom-proxy-1".to_string(),
                            model_id: "gpt-5".to_string(),
                            display_name: "GPT-5".to_string(),
                        }],
                    };
                    *self.mirror.lock().expect("mirror lock") = Some(snapshot.clone());
                    let sinks = self.sinks.lock().expect("sinks lock").clone();
                    for sink in sinks {
                        sink.on_store_mirror_changed(snapshot.clone());
                    }
                    Ok(SorbetControlResult::ProvidersCreate { provider: created })
                }
                SorbetControlCommand::HostSettingsGet { .. } => {
                    Ok(SorbetControlResult::HostSettingsGet {
                        settings: SorbetHostSettings::default(),
                    })
                }
                other => Ok(SorbetControlResult::ProvidersList {
                    providers: vec![SorbetCustomProvider {
                        id: format!("{other:?}"),
                        name: "noop".to_string(),
                        protocol: lody_agent::SorbetCustomProviderProtocol::OpenaiResponses,
                        base_url: String::new(),
                        auth_mode: None,
                        kind: None,
                        preset_id: None,
                        models: Vec::new(),
                    }],
                }),
            }
        }

        async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
            Ok(self.mirror.lock().expect("mirror lock").clone())
        }

        async fn subscribe_store_mirror(
            &self,
            sink: Arc<dyn StoreMirrorSink>,
        ) -> PortResult<StoreMirrorSubscription> {
            self.sinks.lock().expect("sinks lock").push(sink);
            Ok(StoreMirrorSubscription::noop())
        }
    }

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
                // The plaintext Today workspace has no stored history yet; DocBridge reads of the
                // encrypted workspace get opaque bytes it must forward untouched.
                ClientRequest::LoroExportRaw { namespace, .. } if namespace == "ws-m1b-today" => {
                    RpcResult::RawBytes {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(1),
                        bytes_b64: String::new(),
                    }
                }
                ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
                    bytes_b64: base64::engine::general_purpose::STANDARD.encode([0xAA, 0xBB, 0xCC]),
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
                ClientRequest::SyncNamespace { .. } | ClientRequest::SyncRooms { .. } => {
                    RpcResult::SyncReport {
                        tx_id: TxId(tx),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(1),
                    receiving_held: false,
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

    let dir = tempfile::tempdir().expect("tempdir");
    fs::write(dir.path().join("notes.txt"), b"local note content").expect("write notes.txt");
    let sock_path = dir.path().join("run").join("assembled.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));

    let workspace_id = WorkspaceId("ws-m1b-t10".to_string());
    let machine_id = MachineId("machine-m1b-1".to_string());
    let hub = LoroEngineHub::open_dir(dir.path(), machine_id.clone()).expect("open hub");
    let genesis = [0x11u8; 32];
    hub.configure_workspace_e2ee(&workspace_id, genesis, [0x09u8; 32], &[])
        .expect("configure workspace e2ee");

    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
    let profile = ProtocolProfile::lody_v1();
    let owner_seed = [0x01u8; 32];
    let enc_seed = [0x41u8; 32];
    let tr_seed = [0x81u8; 32];
    let ctrl_pk = derive_control_public_key(&owner_seed, &profile);
    let dev_p384 = derive_device_p384_key(&owner_seed, &profile);
    let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
    let tr_pk = ed25519_public_key(&tr_seed);
    let owner_device_id =
        derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);
    let owner_membership_id = hex::encode([0x22u8; 16]);
    let generation = hex::encode([0xAAu8; 32]);
    let ledger_position = 7u64;
    let ledger_head = [0x77u8; 32];

    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: workspace_id.clone(),
        genesis,
        owner_membership_id: owner_membership_id.clone(),
        generation: generation.clone(),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.upsert_device(
        workspace_id.clone(),
        E2eeLedgerDeviceRecord {
            device_id: owner_device_id,
            membership_id: owner_membership_id,
            user_id: UserId("u_owner".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: dev_p384.public_key().to_vec(),
        },
    );
    trust.insert_ledger_head(workspace_id.clone(), ledger_position, ledger_head);
    let recipient_seed = [0x55u8; 32];
    let recipient =
        RpcSecretRecipientV2::from_seed_and_key_id(recipient_seed, "rpc-key-v2-1".to_string())
            .expect("create recipient");
    trust.insert_rpc_secret_seed(
        workspace_id.clone(),
        recipient.public_key().key_id.clone(),
        Zeroizing::new(recipient_seed),
    );

    let sorbet = Arc::new(TestSorbetControl::default());

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let mut daemon_cfg =
        DaemonSubsystemConfig::new(dir.path().to_path_buf(), clock.clone(), ids.clone());
    daemon_cfg.use_storage_lease = false;
    daemon_cfg.in_memory_hub = Some(Arc::clone(&hub));
    daemon_cfg.sorbet_control = Some(Arc::clone(&sorbet) as Arc<dyn SorbetControlPort>);
    daemon_cfg.e2ee_trust =
        Some(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>);
    daemon_cfg.mirror_workspaces = vec![workspace_id.clone()];

    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-m1b-secret".to_string(),
        None,
        clock.clone(),
        ids.clone(),
    );
    cfg.repo_client = Some(repo_client);
    cfg.initial_agent_subsystem_enabled = false;
    cfg.daemon_config = daemon_cfg;

    let state = build_assembled_server_state(cfg)
        .await
        .expect("build assembled server state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. DesktopHost connects and verifies initial agentSubsystem is disabled (`Run local agent` off).
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-m1b-secret",
        None,
        "electron-main",
    )
    .await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_AGENT_SUBSYSTEM_STATUS,
        Some(json!({})),
    ))
    .await;
    let init_sub_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("status resp");
    let init_sub: AgentSubsystemStatusResult =
        serde_json::from_value(init_sub_resp.result.expect("status result")).expect("decode");
    assert!(!init_sub.enabled);
    assert_eq!(init_sub.state, "stopped");
    assert!(!init_sub.e2ee_gateway_active);

    // Start client_port (`LodyClientRuntime`) and mint UiClient & AgentRunner tokens.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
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
    let _ = host.recv_text_json().await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(3),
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
            .expect("ui mint")
            .result
            .expect("ui mint result"),
    )
    .expect("decode ui mint");

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(4),
        METHOD_RUNNER_MINT_TOKEN,
        Some(
            serde_json::to_value(RunnerMintTokenParams {
                workspace_id: Some(workspace_id.0.clone()),
                session_id: Some("sess-m1b".to_string()),
                turn_id: Some("turn-m1b".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let runner_mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("runner mint")
            .result
            .expect("runner mint result"),
    )
    .expect("decode runner mint");

    // 2. Connect UiClient & AgentRunner.
    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &ui_mint.ui_token,
        None,
        "ui-1",
    )
    .await;

    let mut runner = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut runner,
        ClientRole::AgentRunner,
        &runner_mint.runner_token,
        runner_mint.invocation_token.as_deref(),
        "runner-1",
    )
    .await;

    // 3. UiClient and AgentRunner MUST get -32002 FORBIDDEN on agentSubsystem/enable|disable|status.
    for method in [
        METHOD_AGENT_SUBSYSTEM_ENABLE,
        METHOD_AGENT_SUBSYSTEM_DISABLE,
        METHOD_AGENT_SUBSYSTEM_STATUS,
    ] {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            method,
            Some(json!({})),
        ))
        .await;
        let ui_err: JsonRpcResponse =
            serde_json::from_value(ui.recv_text_json().await).expect("ui err");
        assert_eq!(
            ui_err.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "UiClient calling {method} must return -32002 FORBIDDEN"
        );

        runner
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(11),
                method,
                Some(json!({})),
            ))
            .await;
        let run_err: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("runner err");
        assert_eq!(
            run_err.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "AgentRunner calling {method} must return -32002 FORBIDDEN"
        );
    }

    // 4. While agentSubsystem is disabled, ALL AgentRunner methods fail-closed with -32005 UNAVAILABLE.
    for (idx, (method, params)) in [
        ("mcp/initialize", json!({})),
        (METHOD_MCP_LIST_TOOLS, json!({})),
        (
            METHOD_MACHINE_RPC,
            json!({ "method": "machine/ping", "params": { "requestId": "p1" } }),
        ),
        (
            METHOD_FILE_RESOLVE_LOCAL,
            json!({ "workspaceId": workspace_id.0, "sessionId": "sess-m1b", "path": "notes.txt" }),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        runner
            .send_json(&JsonRpcRequest::new(
                RequestId::Number(20 + idx as i64),
                method,
                Some(params),
            ))
            .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(runner.recv_text_json().await).expect("unavail resp");
        assert_eq!(
            resp.error.as_ref().map(|e| e.code),
            Some(error_codes::UNAVAILABLE),
            "AgentRunner '{method}' must return -32005 UNAVAILABLE when disabled"
        );
    }

    // 5. While agentSubsystem is disabled, DesktopWindow (`desktopWorkspace`) works uninterrupted!
    let today_ws = WorkspaceId("ws-m1b-today".to_string());
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(workspace_id.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin main ws");
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(workspace_id.clone()),
            payload: json!({}),
        })
        .await
        .expect("set active");
    state
        .ports
        .client_port
        .execute(lody_client::ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(today_ws.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin today ws");

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(31),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "available".to_string(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": today_ws.0 }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let dw_avail: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("dw avail");
    assert!(
        dw_avail.error.is_none(),
        "dw avail err: {:?}",
        dw_avail.error
    );

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(32),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "openDoc".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": today_ws.0,
                        "docId": "today-u1-2026-12-11",
                        "observationId": "22222222-2222-4222-8222-222222222222"
                    }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let mut got_dw_snapshot = false;
    let mut got_dw_open = false;
    while !got_dw_snapshot || !got_dw_open {
        let val = ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            if val["params"]["channel"].as_str() == Some("doc") {
                let bytes_b64 = val["params"]["payload"]["event"]["file"]["$bytes"]
                    .as_str()
                    .expect("doc bytes");
                let raw = base64::engine::general_purpose::STANDARD
                    .decode(bytes_b64)
                    .expect("decode doc bytes");
                let _ = raw;
                assert_eq!(val["params"]["payload"]["event"]["kind"], json!("snapshot"));
                got_dw_snapshot = true;
            }
            continue;
        }
        let resp: JsonRpcResponse = serde_json::from_value(val).expect("openDoc resp");
        assert!(resp.error.is_none(), "openDoc err: {:?}", resp.error);
        got_dw_open = true;
    }

    // 6. DesktopHost enables agentSubsystem -> starts DaemonRuntime + T10 gateway + Sorbet mirror.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(40),
        METHOD_AGENT_SUBSYSTEM_ENABLE,
        Some(json!({})),
    ))
    .await;
    let enable_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("enable resp");
    assert!(
        enable_resp.error.is_none(),
        "enable err: {:?}",
        enable_resp.error
    );
    let enabled_st: AgentSubsystemStatusResult =
        serde_json::from_value(enable_resp.result.expect("enable result")).expect("decode");
    assert!(enabled_st.enabled);
    assert_eq!(enabled_st.state, "running");
    assert!(enabled_st.sorbet_mirror_active);
    assert!(enabled_st.e2ee_gateway_active);

    // 7. AgentRunner now succeeds on allowed runner/session/machine/MCP/preview calls!
    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(41),
            METHOD_MACHINE_RPC,
            Some(
                serde_json::to_value(MachineRpcParams {
                    machine_id: Some(machine_id.0.clone()),
                    workspace_id: Some(workspace_id.0.clone()),
                    session_id: Some("sess-m1b".to_string()),
                    turn_id: Some("turn-m1b".to_string()),
                    method: "machine/ping".to_string(),
                    params: json!({ "requestId": "ping-m1b" }),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let ping_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("ping resp");
    assert!(ping_resp.error.is_none(), "ping err: {:?}", ping_resp.error);
    let ping_res = ping_resp.result.as_ref().expect("res");
    assert_eq!(ping_res["data"]["machineId"], json!(machine_id.0));
    assert_eq!(ping_res["data"]["type"], json!("machine/ping_response"));
    assert_eq!(ping_res["data"]["success"], json!(true));

    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(42),
            METHOD_MCP_LIST_TOOLS,
            Some(json!({ "workspaceId": workspace_id.0, "sessionId": "sess-m1b" })),
        ))
        .await;
    let list_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("list resp");
    assert!(list_resp.error.is_none());

    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(43),
            METHOD_FILE_RESOLVE_LOCAL,
            Some(
                serde_json::to_value(FileResolveLocalParams {
                    workspace_id: workspace_id.0.clone(),
                    session_id: "sess-m1b".to_string(),
                    path: "notes.txt".to_string(),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let file_resp: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("file resp");
    assert!(file_resp.error.is_none());
    assert_eq!(file_resp.result.expect("res")["exists"], json!(true));

    // 8. Verify live T10 E2eeRemoteRpcGateway + rpc-secret v2 unseal inside AppServerState!
    // Save cfg-sorbet-1 into the encrypted workspace's private machine Agent store.
    let saved_sorbet = hub
        .control_machine_agents(
            &workspace_id,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000901",
                "expectedRevision": null,
                "_now": 1_000,
                "config": {
                    "id": "cfg-sorbet-1",
                    "machineId": machine_id.0,
                    "cliType": "builtin",
                    "agentType": "sorbet",
                    "name": "Sorbet",
                    "env": {},
                },
            }),
        )
        .expect("seed cfg-sorbet-1 in private store");
    assert_eq!(saved_sorbet["ok"], json!(true), "{saved_sorbet}");

    let req_id = "req-m1b-sorbet-1";
    let method = "sorbet/providers-create";
    let secret_ctx =
        sorbet_rpc_secret_context(&workspace_id.0, &machine_id.0, method, req_id).expect("ctx");
    let api_key_env =
        encrypt_rpc_secret_v2(recipient.public_key(), "sk-ant-m1b-secret-42", &secret_ctx)
            .expect("encrypt secret");
    let sorbet_params = json!({
        "configId": "cfg-sorbet-1",
        "provider": {
            "name": "M1b Gateway",
            "protocol": "openai-responses",
            "baseUrl": "http://127.0.0.1:4000/v1",
            "models": [{ "id": "gpt-5", "name": "GPT-5" }]
        },
        "apiKey": api_key_env,
    });
    let digest = canonical_intent_digest(&json!({
        "v": 1,
        "method": method,
        "params": sorbet_params,
    }))
    .expect("digest");
    let intent = ExecutionIntentSubject {
        kind: IntentKind::MemberMessage,
        genesis,
        workspace_id: workspace_id.0.clone(),
        target_machine_id: machine_id.0.clone(),
        scope: machine_id.0.clone(),
        message_id: req_id.to_string(),
        content_digest: digest,
        ledger_position,
        ledger_head,
    }
    .sign_record_with_device_seed(&owner_seed, owner_device_id, &profile)
    .expect("sign intent")
    .encode_base64url()
    .expect("encode intent");

    let sorbet_out = state
        .agent_subsystem
        .execute_remote_e2ee_rpc(RemoteE2eeRpcEnvelope {
            workspace_id: workspace_id.clone(),
            machine_id: machine_id.clone(),
            request_id: req_id.to_string(),
            method: method.to_string(),
            params: sorbet_params,
            requester_device_id_hex: hex::encode(owner_device_id),
            e2ee_intent: Some(intent),
        })
        .await
        .expect("sorbet/providers-create via AppServerState DaemonRuntime");
    assert_eq!(sorbet_out["type"], json!("sorbet/providers-create"));
    assert_eq!(sorbet_out["provider"]["name"], json!("M1b Gateway"));
    let recorded = sorbet.commands.lock().expect("cmd lock").clone();
    assert!(matches!(
        recorded.last(),
        Some(SorbetControlCommand::ProvidersCreate { provider })
            if provider.name == "M1b Gateway"
    ));

    // Verify DaemonStoreMirrorSink wrote sanitized sorbetStore without secrets to Machine Flock.
    let exported = hub
        .export_room_delta(
            &workspace_id,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.0),
            },
            None,
        )
        .expect("export mf");
    let serialized_mf = serde_json::to_string(&exported).expect("ser mf");
    assert!(!serialized_mf.contains("sk-ant-m1b-secret-42"));

    // 9. DesktopHost disables agentSubsystem in-place -> AgentRunner fails closed (-32005), UiClient unaffected!
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(50),
        METHOD_AGENT_SUBSYSTEM_DISABLE,
        Some(json!({})),
    ))
    .await;
    let disable_resp: JsonRpcResponse =
        serde_json::from_value(host.recv_text_json().await).expect("disable resp");
    let disabled_st: AgentSubsystemStatusResult =
        serde_json::from_value(disable_resp.result.expect("disable result")).expect("decode");
    assert!(!disabled_st.enabled);
    assert_eq!(disabled_st.state, "stopped");
    assert!(!disabled_st.e2ee_gateway_active);

    runner
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(51),
            METHOD_MCP_LIST_TOOLS,
            Some(json!({})),
        ))
        .await;
    let runner_after_disable: JsonRpcResponse =
        serde_json::from_value(runner.recv_text_json().await).expect("after disable");
    assert_eq!(
        runner_after_disable.error.as_ref().map(|e| e.code),
        Some(error_codes::UNAVAILABLE)
    );

    // UiClient desktopWorkspace continues uninterrupted after agentSubsystem disable!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(52),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "desktopWorkspace".to_string(),
                    action: "openDoc".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": today_ws.0,
                        "docId": "today-u1-2026-12-11",
                        "observationId": "33333333-3333-4333-8333-333333333333",
                    }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let mut got_bin = false;
    let mut got_ok = false;
    while !got_bin || !got_ok {
        let val = ui.recv_text_json().await;
        if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
            if val["params"]["channel"].as_str() == Some("doc") {
                let bytes_b64 = val["params"]["payload"]["event"]["file"]["$bytes"]
                    .as_str()
                    .expect("doc bytes");
                let raw = base64::engine::general_purpose::STANDARD
                    .decode(bytes_b64)
                    .expect("decode doc bytes");
                let _ = raw;
                assert_eq!(val["params"]["payload"]["event"]["kind"], json!("snapshot"));
                got_bin = true;
            }
            continue;
        }
        let r: JsonRpcResponse = serde_json::from_value(val).expect("json");
        assert!(
            r.error.is_none(),
            "openDoc after disable failed: {:?}",
            r.error
        );
        got_ok = true;
    }

    server.shutdown().await;
    state.agent_subsystem.shutdown().await;
    repo_task.abort();
}

#[tokio::test]
async fn ui_client_18b_pipe_drives_real_loro_e2ee_runtime_with_reverse_kek_rpc() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use lody_app_protocol::ClientReplyDto;
    use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
        LodyControlBackend, ServerId, ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        CapabilitySet, IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId,
        PlatformCapability, PortResult, StreamsSyncToken, UserId,
    };
    use loro_e2ee::{MemE2eeStore, SimControlCloud};
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, FlockReadPage, KEYRING_SECRET_FRAME_TAG, RpcResult,
        ServerMessage, TxId, WireValue, decode_json_body, decode_keyring_secret_frame,
        encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::duplex;

    struct E2eeTestAuth;
    #[async_trait::async_trait]
    impl AuthAndAccessPort for E2eeTestAuth {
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
            Ok(Some(UserId("user-e2ee-1".to_string())))
        }
    }

    struct E2eeTestStreams;
    #[async_trait::async_trait]
    impl StreamsTokenPort for E2eeTestStreams {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Ok(StreamsSyncToken {
                token: "streams-tok".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                expires_at_epoch_ms: 1_760_000_060_000,
            })
        }
    }

    struct E2eeTestControl {
        relays: IrohRelaySet,
    }
    #[async_trait::async_trait]
    impl E2eeControlPort for E2eeTestControl {
        async fn mint_encrypted_content_token(
            &self,
            workspace_id: &WorkspaceId,
            credential: &str,
        ) -> PortResult<StreamsSyncToken> {
            Ok(StreamsSyncToken {
                token: format!("enc-tok:{}:{credential}", workspace_id.0),
                sync_url: "https://streams.invalid".to_string(),
                expires_at_epoch_ms: 1_760_000_120_000,
            })
        }
        fn iroh_relays(&self) -> Option<&IrohRelaySet> {
            Some(&self.relays)
        }
    }

    struct E2eeTestBackend {
        profile: ServerProfile,
        auth: E2eeTestAuth,
        streams: E2eeTestStreams,
        e2ee: E2eeTestControl,
    }
    impl LodyControlBackend for E2eeTestBackend {
        fn profile(&self) -> &ServerProfile {
            &self.profile
        }
        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            &self.auth
        }
        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            &self.streams
        }
        fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
            Some(&self.e2ee)
        }
    }

    let (client_io, server_io) = duplex(256 * 1024);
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
            if body.first() == Some(&KEYRING_SECRET_FRAME_TAG) {
                let Ok((k_env, _secret)) = decode_keyring_secret_frame(&body) else {
                    continue;
                };
                tx += 1;
                let reply = ServerMessage::Ok {
                    req_id: k_env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(tx),
                        room_tx_id: TxId(tx),
                        receiving_held: false,
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && (writer.write_all(&frame).await.is_err() || writer.flush().await.is_err())
                {
                    break;
                }
                continue;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            tx += 1;
            let data = match env.request {
                ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(tx),
                    bytes_b64: BASE64_STANDARD.encode([0x11, 0x22, 0x33]),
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
                ClientRequest::SyncNamespace { .. } | ClientRequest::SyncRooms { .. } => {
                    RpcResult::SyncReport {
                        tx_id: TxId(tx),
                        pushed_frames: 0,
                        pulled_frames: 0,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(tx),
                    receiving_held: false,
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

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("e2ee-real.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let cloud = Arc::new(SimControlCloud::new(
        loro_e2ee::loro_e2ee_core::ProtocolProfile::lody_v1(),
    ));
    let mem_store = Arc::new(MemE2eeStore::new());
    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let backend = Arc::new(E2eeTestBackend {
        profile: ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-e2ee-m1b".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://lody.ai".to_string(),
                site_origin: Some("https://lody.ai".to_string()),
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: Some(IrohRelaySet {
                    urls: vec!["https://relay.lody.ai".to_string()],
                    bearer_token: None,
                }),
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([PlatformCapability::CloudSync]),
                    rpc_secret_v2: false,
                },
            },
            network: BackendNetworkPolicy::default(),
        },
        auth: E2eeTestAuth,
        streams: E2eeTestStreams,
        e2ee: E2eeTestControl {
            relays: IrohRelaySet {
                urls: vec!["https://relay.lody.ai".to_string()],
                bearer_token: None,
            },
        },
    });

    let mut cfg = AppServerAssemblyConfig::new(
        dir.path().to_path_buf(),
        "host-e2ee-sec".to_string(),
        None,
        clock.clone(),
        ids.clone(),
    );
    cfg.repo_client = Some(repo_client);
    cfg.control_backend = Some(backend);
    cfg.e2ee_store = Some(mem_store);
    cfg.e2ee_blind_backend = Some(Arc::clone(&cloud) as Arc<dyn loro_e2ee::E2eeBackend>);
    cfg.initial_agent_subsystem_enabled = false;

    let state = build_assembled_server_state(cfg)
        .await
        .expect("build assembled server state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // 1. DesktopHost connects, starts runtime, mints ui_token, then enters reverse-RPC custody loop.
    let mut host = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-e2ee-sec",
        None,
        "desktop-host-custody",
    )
    .await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_DAEMON_START,
        Some(
            serde_json::to_value(DaemonStartParams {
                workspace_id: None,
                read_only_offline: false,
                ..Default::default()
            })
            .expect("ser"),
        ),
    ))
    .await;
    let _ = host.recv_text_json().await;

    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_UI_MINT_TOKEN,
        Some(
            serde_json::to_value(UiMintTokenParams {
                window_label: Some("e2ee-window".to_string()),
                ttl_ms: Some(60_000),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let minted: UiMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host.recv_text_json().await)
            .expect("mint")
            .result
            .expect("mint res"),
    )
    .expect("decode");

    let wrap_calls = Arc::new(AtomicUsize::new(0));
    let unwrap_calls = Arc::new(AtomicUsize::new(0));
    let seen_plain_keks = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let wrap_calls_bg = Arc::clone(&wrap_calls);
    let unwrap_calls_bg = Arc::clone(&unwrap_calls);
    let seen_keks_bg = Arc::clone(&seen_plain_keks);

    let host_responder = tokio::spawn(async move {
        let mut stored_by_wrapped: BTreeMap<String, String> = BTreeMap::new();
        while let Some(msg) = host.recv_message().await {
            if msg.kind != WireFrameKind::RpcJson {
                continue;
            }
            let Ok(req) = serde_json::from_slice::<JsonRpcRequest>(&msg.payload) else {
                continue;
            };
            let resp = match req.method.as_str() {
                METHOD_HOST_KEK_WRAP => {
                    let params: HostKekWrapParams =
                        serde_json::from_value(req.params.unwrap_or_default()).expect("wrap p");
                    wrap_calls_bg.fetch_add(1, Ordering::SeqCst);
                    seen_keks_bg
                        .lock()
                        .expect("kek log")
                        .push(params.plaintext_kek_b64.clone());
                    let raw = BASE64_STANDARD
                        .decode(params.plaintext_kek_b64.as_bytes())
                        .expect("decode plain kek");
                    let mut wrapped = vec![0x5Au8];
                    wrapped.extend_from_slice(&raw);
                    let wrapped_b64 = BASE64_STANDARD.encode(&wrapped);
                    stored_by_wrapped.insert(wrapped_b64.clone(), params.plaintext_kek_b64);
                    JsonRpcResponse::ok(
                        req.id,
                        json!({
                            "keyId": params.key_id,
                            "wrappedKekB64": wrapped_b64,
                        }),
                    )
                }
                METHOD_HOST_KEK_UNWRAP => {
                    let params: HostKekUnwrapParams =
                        serde_json::from_value(req.params.unwrap_or_default()).expect("unwrap p");
                    unwrap_calls_bg.fetch_add(1, Ordering::SeqCst);
                    match params.wrapped_kek_b64 {
                        Some(w) => match stored_by_wrapped.get(&w) {
                            Some(plain_b64) => {
                                JsonRpcResponse::ok(req.id, json!({ "plaintextKekB64": plain_b64 }))
                            }
                            None => JsonRpcResponse::err(
                                req.id,
                                error_codes::FORBIDDEN,
                                "unknown wrapped kek",
                                None,
                            ),
                        },
                        None => JsonRpcResponse::err(
                            req.id,
                            error_codes::METHOD_NOT_FOUND,
                            "not found",
                            Some(json!({ "code": "not_found" })),
                        ),
                    }
                }
                METHOD_HOST_PASSKEY_ASSERT => {
                    let params: HostPasskeyAssertParams =
                        serde_json::from_value(req.params.unwrap_or_default()).expect("pk p");
                    JsonRpcResponse::ok(req.id, json!({ "assertionB64": params.challenge_b64 }))
                }
                METHOD_HOST_AUTH_TOKEN => {
                    let _params: HostAuthTokenParams =
                        serde_json::from_value(req.params.unwrap_or_default()).expect("auth p");
                    JsonRpcResponse::ok(req.id, json!({ "token": "desktop-bearer-tok" }))
                }
                other => panic!("unexpected DesktopHost reverse RPC: {other}"),
            };
            host.send_json(&resp).await;
        }
    });

    // 2. UiClient connects over 18B pipe and receives E2EE push via desktop-workspace/event.
    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "ui-e2ee",
    )
    .await;

    let ws = WorkspaceId("ws-e2ee-real".to_string());

    async fn ui_exec(
        ui: &mut RawPipeClient,
        id: i64,
        command: ClientCommandDto,
        seen_events: &mut Vec<Value>,
    ) -> JsonRpcResponse {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(id),
            METHOD_CLIENT_EXECUTE,
            Some(serde_json::to_value(ClientExecuteParams { command }).expect("ser")),
        ))
        .await;
        loop {
            let val = ui.recv_text_json().await;
            if val.get("method").and_then(Value::as_str) == Some(METHOD_DESKTOP_WORKSPACE_EVENT) {
                seen_events.push(val["params"].clone());
                continue;
            }
            return serde_json::from_value(val).expect("resp");
        }
    }

    let mut events = Vec::new();

    // Step A: desktop_status before creation -> fail closed with e2ee_missing-binding (-32008).
    let st_resp = ui_exec(
        &mut ui,
        10,
        ClientCommandDto::E2ee {
            action: "desktop_status".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert_eq!(
        st_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::NOT_FOUND),
        "expected NOT_FOUND before creation, got: {:?}",
        st_resp.error
    );

    // Step B: desktop_prepare_creation + desktop_record_created -> triggers host/kek-wrap, zero raw KEK leaked!
    let prep_resp = ui_exec(
        &mut ui,
        11,
        ClientCommandDto::E2ee {
            action: "desktop_prepare_creation".to_string(),
            workspace_id: ws.clone(),
            payload: json!({
                "accountId": "user-e2ee-1",
                "requestId": "req-e2ee-real-01",
                "name": "Real Vault",
                "slug": ws.0,
            }),
        },
        &mut events,
    )
    .await;
    assert!(prep_resp.error.is_none(), "prep err: {:?}", prep_resp.error);
    let ClientReplyDto::Json {
        data: prep_data, ..
    } = serde_json::from_value::<lody_app_protocol::ClientExecuteResult>(
        prep_resp.result.expect("prep"),
    )
    .expect("dec")
    .reply
    else {
        panic!("expected json");
    };
    let genesis_hash_hex = prep_data["genesisHashHex"]
        .as_str()
        .expect("genesisHashHex")
        .to_string();
    let genesis_rec_hex = prep_data["genesisRecordHex"]
        .as_str()
        .expect("genesisRecordHex");
    let decode_hex_bytes = |s: &str| -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex byte"))
            .collect()
    };
    let gid: [u8; 32] = decode_hex_bytes(&genesis_hash_hex)
        .try_into()
        .expect("32-byte gid");
    let genesis_rec = decode_hex_bytes(genesis_rec_hex);
    loro_e2ee::E2eeBackend::append_ledger_event(cloud.as_ref(), &gid, 0, genesis_rec)
        .await
        .expect("append genesis event to sim cloud");

    let create_resp = ui_exec(
        &mut ui,
        12,
        ClientCommandDto::E2ee {
            action: "desktop_record_created".to_string(),
            workspace_id: ws.clone(),
            payload: json!({
                "workspaceId": ws.0,
                "genesisHash": genesis_hash_hex,
                "requestId": "req-e2ee-real-01",
            }),
        },
        &mut events,
    )
    .await;
    assert!(
        create_resp.error.is_none(),
        "desktop_record_created err: {:?}",
        create_resp.error
    );
    let create_raw_json = serde_json::to_string(&create_resp).expect("ser");
    for plain_kek in seen_plain_keks.lock().expect("keks").iter() {
        assert!(
            !create_raw_json.contains(plain_kek),
            "UiClient reply leaked raw KEK!"
        );
    }
    let open_after_create = ui_exec(
        &mut ui,
        13,
        ClientCommandDto::E2ee {
            action: "desktop_open".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        open_after_create.error.is_none(),
        "desktop_open err: {:?}",
        open_after_create.error
    );
    let st_after_create = ui_exec(
        &mut ui,
        140,
        ClientCommandDto::E2ee {
            action: "desktop_status".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        st_after_create.error.is_none(),
        "desktop_status err: {:?}",
        st_after_create.error
    );
    let ClientReplyDto::Json {
        data: create_data, ..
    } = serde_json::from_value::<lody_app_protocol::ClientExecuteResult>(
        st_after_create.result.expect("status"),
    )
    .expect("dec")
    .reply
    else {
        panic!("expected json");
    };
    assert_eq!(create_data["hasCurrentKey"], json!(true));
    assert!(create_data["writeEpoch"].is_number());
    assert!(wrap_calls.load(Ordering::SeqCst) >= 1);

    // Step C: desktop_close + desktop_open -> triggers DesktopHost host/kek-unwrap reverse RPC!
    let close_resp = ui_exec(
        &mut ui,
        14,
        ClientCommandDto::E2ee {
            action: "desktop_close".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        close_resp.error.is_none(),
        "desktop_close err: {:?}",
        close_resp.error
    );

    let open_resp = ui_exec(
        &mut ui,
        16,
        ClientCommandDto::E2ee {
            action: "desktop_open".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        open_resp.error.is_none(),
        "desktop_open err: {:?}",
        open_resp.error
    );
    let open_json = serde_json::to_string(&open_resp).expect("ser");
    for plain_kek in seen_plain_keks.lock().expect("keks").iter() {
        assert!(
            !open_json.contains(plain_kek),
            "desktop_open leaked raw KEK!"
        );
    }
    assert!(unwrap_calls.load(Ordering::SeqCst) >= 1);

    // Step D: zero-key guard rejects read_kek/unwrap_kek/rewrap_kek with -32002 FORBIDDEN.
    for (req_id, forbidden_action) in [(17, "rewrap_kek"), (18, "read_kek"), (19, "unwrap_kek")] {
        let leak_resp = ui_exec(
            &mut ui,
            req_id,
            ClientCommandDto::E2ee {
                action: forbidden_action.to_string(),
                workspace_id: ws.clone(),
                payload: json!({}),
            },
            &mut events,
        )
        .await;
        assert_eq!(
            leak_resp.error.as_ref().map(|e| e.code),
            Some(error_codes::FORBIDDEN),
            "expected FORBIDDEN for UiClient '{forbidden_action}'"
        );
    }

    // Step E: unlocked desktopWorkspace works seamlessly and pushes E2EE events over desktop-workspace/event!
    let avail_ok = ui_exec(
        &mut ui,
        20,
        ClientCommandDto::Extended {
            namespace: "desktopWorkspace".to_string(),
            action: "available".to_string(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0 }),
        },
        &mut events,
    )
    .await;
    assert!(
        avail_ok.error.is_none(),
        "unlocked available err: {:?}",
        avail_ok.error
    );

    // Wait briefly via status check if async event watcher hasn't flushed yet, then assert E2EE event arrived.
    if !events.iter().any(|e| {
        e.get("channel").and_then(Value::as_str) == Some("e2ee")
            && e["payload"]["workspaceId"] == json!(ws.0)
            && e["payload"]["kind"] == json!("sealingHeld")
            && e["payload"]["held"] == json!(false)
    }) {
        let _ = ui_exec(
            &mut ui,
            21,
            ClientCommandDto::E2ee {
                action: "desktop_refresh".to_string(),
                workspace_id: ws.clone(),
                payload: json!({}),
            },
            &mut events,
        )
        .await;
    }
    assert!(
        events.iter().any(|e| {
            e.get("channel").and_then(Value::as_str) == Some("e2ee")
                && e["payload"]["workspaceId"] == json!(ws.0)
                && e["payload"]["kind"] == json!("sealingHeld")
                && e["payload"]["held"] == json!(false)
        }),
        "expected desktop-workspace/event E2EE unlocked push, got {events:?}"
    );

    host_responder.abort();
    server.shutdown().await;
    repo_task.abort();
}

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
async fn wave_h2a_write_side_seq_preemption_zero_p2_loss_and_mid_stream_replay() {
    use lody_app_server::queue::{ContiguousAckTracker, QueuedOutboundAction};

    // 1. ContiguousAckTracker only advances cumulative ack on gapless prefixes.
    let mut tracker = ContiguousAckTracker::default();
    assert_eq!(tracker.observe(1), 1);
    assert_eq!(tracker.observe(3), 1);
    assert_eq!(tracker.observe(4), 1);
    assert_eq!(tracker.observe(2), 4);

    // 2. Write-side seq assignment under P0/P1 preemption never drops incomplete P2 snapshots!
    let queue = OutboundQueue::new(OutboundQueueConfig::default());
    let snap_a = vec![0xAAu8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 8]; // 8 chunks
    let snap_b = vec![0xBBu8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 4]; // 4 chunks
    queue
        .try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocOpenSnapshot,
            base_flags: 0,
            stream_id: Some(1),
            header: Some(HybridFrameHeader {
                workspace_id: Some("ws-1".to_string()),
                stream_key: Some("snap-a".to_string()),
                ..HybridFrameHeader::default()
            }),
            payload: &snap_a,
            record_in_replay: true,
            cas_lease: None,
        })
        .expect("enqueue snap_a");
    queue
        .try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocOpenSnapshot,
            base_flags: 0,
            stream_id: Some(2),
            header: Some(HybridFrameHeader {
                workspace_id: Some("ws-1".to_string()),
                stream_key: Some("snap-b".to_string()),
                ..HybridFrameHeader::default()
            }),
            payload: &snap_b,
            record_in_replay: true,
            cas_lease: None,
        })
        .expect("enqueue snap_b");

    let mut popped_seqs = Vec::new();
    // Pop 2 chunks of snap_a (write-side seqs 1, 2) while leaving 6 chunks queued.
    for expected_seq in 1..=2 {
        let (act, _, _) = queue.pop_next_action().expect("pop p2 chunk");
        match act {
            QueuedOutboundAction::Wire(f) => {
                assert_eq!(f.seq_id, expected_seq);
                popped_seqs.push(f.seq_id);
            }
            other => panic!("expected Wire, got {other:?}"),
        }
    }

    // Interleave P0 RpcJson (e.g. CancelSession response) + P1 RpcJson while snap_a (mid-stream) and snap_b (unsent) sit in queue.
    queue.enqueue_json_response(
        WirePriority::P0,
        &JsonRpcResponse::ok(RequestId::Number(76), json!({ "cancelled": true })),
    );
    queue.enqueue_json_response(
        WirePriority::P1,
        &JsonRpcResponse::ok(RequestId::Number(77), json!({ "ok": true })),
    );
    let mut preempt_max_seq = 0u32;
    for expected_seq in 3..=4 {
        let (act, _, _) = queue.pop_next_action().expect("pop preempt");
        match act {
            QueuedOutboundAction::Wire(f) => {
                assert_eq!(f.seq_id, expected_seq);
                popped_seqs.push(f.seq_id);
                preempt_max_seq = f.seq_id;
            }
            other => panic!("expected Wire, got {other:?}"),
        }
    }

    // Peer cumulative Ack(4) MUST keep BOTH snap_a (incomplete!) and snap_b (unsent!) in ReplayBuffer!
    queue.ack_peer_seq(preempt_max_seq);

    // Pop remaining 6 chunks of snap_a + 4 chunks of snap_b; verify strictly monotonic seqs.
    let mut snap_a_tail = 0usize;
    let mut snap_b_chunks = 0usize;
    while let Some((act, _, _)) = queue.pop_next_action() {
        match act {
            QueuedOutboundAction::Wire(f) => {
                assert_eq!(f.seq_id, popped_seqs.last().copied().unwrap_or(0) + 1);
                popped_seqs.push(f.seq_id);
                if f.stream_id == 1 {
                    snap_a_tail += 1;
                } else if f.stream_id == 2 {
                    snap_b_chunks += 1;
                }
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    assert_eq!(snap_a_tail, 6);
    assert_eq!(snap_b_chunks, 4);
    assert_eq!(popped_seqs, (1..=14).collect::<Vec<_>>());

    // 3. Simulate mid-stream abrupt drop at `ack_id = preempt_max_seq` (4) after partial send:
    // ReplayBuffer must replay complete logical `snap_a` (8 chunks, chunk 0 header intact) & `snap_b` (4 chunks)!
    let (_next_seq, _next_stream, mut replay) = queue.snapshot_replay_state();
    let drained = replay
        .drain_since(preempt_max_seq)
        .expect("drain_since mid-stream");
    assert_eq!(drained.len(), 2, "must retain both P2 logical snapshots");
    assert_eq!(drained[0].frames.len(), 8);
    assert_eq!(drained[1].frames.len(), 4);

    let replay_queue = OutboundQueue::new(OutboundQueueConfig::default());
    replay_queue.restore_replay_state(15, 3, replay);
    replay_queue
        .enqueue_replayed_messages(drained)
        .expect("re-enqueue full logical snapshots");

    let mut reassembler = WireFrameReassembler::new();
    let mut recovered_docs = Vec::new();
    let mut replay_seqs = Vec::new();
    while let Some((act, _, _)) = replay_queue.pop_next_action() {
        if let QueuedOutboundAction::Wire(f) = act {
            replay_seqs.push(f.seq_id);
            if let Some(msg) = reassembler
                .push(*f)
                .expect("reassemble replayed chunked P2")
            {
                recovered_docs.push(msg.payload);
            }
        }
    }
    assert_eq!(replay_seqs, (15..=26).collect::<Vec<_>>());
    assert_eq!(recovered_docs.len(), 2);
    assert_eq!(recovered_docs[0], snap_a);
    assert_eq!(recovered_docs[1], snap_b);

    // 4. High-concurrency multi-task P0/P1/P2 stress: 0 lost P2 snapshots and strict write-side seq monotonicity.
    let stress_queue = Arc::new(OutboundQueue::new(OutboundQueueConfig {
        max_bytes: 32 * 1024 * 1024,
        ..OutboundQueueConfig::default()
    }));
    let stress_payload = Arc::new(vec![0xCDu8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 3]); // 192 KiB (3 chunks each)
    let p2_total_msgs = 16usize;
    let p0_total_msgs = 40usize;
    let p1_total_msgs = 40usize;

    let q_p2 = Arc::clone(&stress_queue);
    let payload_p2 = Arc::clone(&stress_payload);
    let p2_prod = tokio::spawn(async move {
        for i in 0..p2_total_msgs {
            q_p2.try_enqueue_message(OutboundMessageSpec {
                priority: WirePriority::P2,
                kind: WireFrameKind::DocOpenSnapshot,
                base_flags: 0,
                stream_id: Some((100 + i) as u16),
                header: Some(HybridFrameHeader {
                    workspace_id: Some("ws-stress".to_string()),
                    stream_key: Some(format!("doc-{i}")),
                    ..HybridFrameHeader::default()
                }),
                payload: &payload_p2,
                record_in_replay: true,
                cas_lease: None,
            })
            .expect("enqueue P2 snapshot");
            tokio::task::yield_now().await;
        }
    });

    let q_p0 = Arc::clone(&stress_queue);
    let p0_prod = tokio::spawn(async move {
        for i in 0..p0_total_msgs {
            q_p0.enqueue_json_response(
                WirePriority::P0,
                &JsonRpcResponse::ok(
                    RequestId::String(format!("p0-{i}")),
                    json!({ "cancelled": true }),
                ),
            );
            tokio::task::yield_now().await;
        }
    });

    let q_p1 = Arc::clone(&stress_queue);
    let p1_prod = tokio::spawn(async move {
        for i in 0..p1_total_msgs {
            q_p1.enqueue_json_response(
                WirePriority::P1,
                &JsonRpcResponse::ok(RequestId::Number(i as i64), json!({ "ok": true })),
            );
            tokio::task::yield_now().await;
        }
    });

    let (r_p2, r_p0, r_p1) = tokio::join!(p2_prod, p0_prod, p1_prod);
    r_p2.expect("p2 producer");
    r_p0.expect("p0 producer");
    r_p1.expect("p1 producer");

    let mut last_seq = 0u32;
    let mut p2_reasm = WireFrameReassembler::new();
    let mut completed_p2 = 0usize;
    let mut observed_p0 = 0usize;
    let mut observed_p1 = 0usize;
    while let Some((act, _, _)) = stress_queue.pop_next_action() {
        if let QueuedOutboundAction::Wire(f) = act {
            assert!(
                f.seq_id > last_seq,
                "write-side seq_id must strictly increase: {} <= {}",
                f.seq_id,
                last_seq
            );
            last_seq = f.seq_id;
            if let Some(msg) = p2_reasm.push(*f).expect("reassemble stress frame") {
                match msg.kind {
                    WireFrameKind::DocOpenSnapshot => {
                        assert_eq!(msg.payload, *stress_payload);
                        completed_p2 += 1;
                    }
                    WireFrameKind::RpcJson => {
                        let resp: JsonRpcResponse =
                            serde_json::from_slice(&msg.payload).expect("parse rpc");
                        match resp.id {
                            RequestId::String(_) => observed_p0 += 1,
                            RequestId::Number(_) => observed_p1 += 1,
                        }
                    }
                    other => panic!("unexpected stress kind: {other:?}"),
                }
            }
        }
    }
    assert_eq!(completed_p2, p2_total_msgs);
    assert_eq!(observed_p0, p0_total_msgs);
    assert_eq!(observed_p1, p1_total_msgs);
}

#[tokio::test]
async fn wave_h2a_accept_classification_bounded_shutdown_cas_leases_and_routing_hardening() {
    use lody_app_server::cas::CasStore;
    use lody_app_server::transport::is_transient_accept_error;
    use std::io::{Error, ErrorKind};

    // 1. Transient vs fatal accept error classification.
    assert!(is_transient_accept_error(&Error::from(
        ErrorKind::ConnectionAborted
    )));
    assert!(is_transient_accept_error(&Error::from(
        ErrorKind::WouldBlock
    )));
    #[cfg(unix)]
    {
        assert!(is_transient_accept_error(&Error::from_raw_os_error(24))); // EMFILE
        assert!(is_transient_accept_error(&Error::from_raw_os_error(23))); // ENFILE
    }
    assert!(!is_transient_accept_error(&Error::from(
        ErrorKind::PermissionDenied
    )));

    // 2. CasStore sweeps leftover orphan files on startup while deleting leased blobs on ACK.
    let dir = tempfile::tempdir().expect("tempdir");
    let cas_dir = dir.path().join("cas");
    fs::create_dir_all(&cas_dir).expect("mkdir cas");
    let orphan_blob = cas_dir.join("deadbeef-999-0.blob");
    let keep_subdir = cas_dir.join("nested-dir");
    fs::create_dir_all(&keep_subdir).expect("mkdir subdir");
    fs::write(&orphan_blob, b"stale-temp").expect("write orphan blob");
    let cas = Arc::new(CasStore::new(cas_dir).expect("init cas sweeps orphans"));
    assert!(
        !orphan_blob.exists(),
        "CasStore::new must sweep orphan files on startup"
    );
    assert!(
        keep_subdir.exists(),
        "CasStore::new must not remove subdirectories"
    );
    let (blob_ref, lease) = cas
        .write_blob_leased_async(b"leased-cas-content".to_vec())
        .await
        .expect("write leased blob");
    let leased_path = std::path::PathBuf::from(&blob_ref.path);
    assert!(leased_path.exists());
    // Queue + replay ownership retains CasLease until acked!
    let cas_queue = OutboundQueue::new(OutboundQueueConfig::default());
    cas_queue
        .try_enqueue_message(OutboundMessageSpec {
            priority: WirePriority::P2,
            kind: WireFrameKind::DocOpenSnapshot,
            base_flags: WIRE_FLAG_CAS_REF,
            stream_id: None,
            header: Some(HybridFrameHeader {
                workspace_id: Some("ws-cas".to_string()),
                stream_key: Some("doc-lease".to_string()),
                cas_ref: Some(blob_ref.clone()),
                ..HybridFrameHeader::default()
            }),
            payload: &[],
            record_in_replay: true,
            cas_lease: Some(lease),
        })
        .expect("enqueue cas leased frame");
    let (popped, _, _) = cas_queue.pop_next_action().expect("pop cas frame");
    let popped_seq = match popped {
        lody_app_server::queue::QueuedOutboundAction::Wire(f) => f.seq_id,
        other => panic!("expected Wire, got {other:?}"),
    };
    assert!(
        leased_path.exists(),
        "CAS blob must remain alive in ReplayBuffer until peer ACK"
    );
    cas_queue.ack_peer_seq(popped_seq);
    assert!(
        !leased_path.exists(),
        "CAS blob must be deleted once peer ACKs its logical message"
    );

    // 3. Spin up server for:
    // - preempted old DesktopHost rejected on server/shutdown & DesktopHost resume rejected;
    // - retired DocLocalUpdate rejected with FORBIDDEN;
    // - >16 MiB message returning -32007 PAYLOAD_TOO_LARGE;
    // - slow client bounded server/shutdown within drain_timeout_ms.
    struct HugeMcpPort {
        inner: StubAgentRunnerPort,
        huge_blob: String,
    }
    #[async_trait::async_trait]
    impl lody_app_server::ports::AgentRunnerPort for HugeMcpPort {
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
                content: json!({ "huge": self.huge_blob }),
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

    let sock_path = dir.path().join("run").join("h2a.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let stub_client = Arc::new(StubLodyClientPort::new(clock.clone()));
    let client_port: Arc<dyn LodyClientPort> = Arc::clone(&stub_client) as Arc<dyn LodyClientPort>;
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(HugeMcpPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
            huge_blob: "H".repeat(16 * 1024 * 1024 + 4096),
        }),
        clock,
        ids,
    });
    let state = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-h2a".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build state");
    let server = start_uds_server(&sock_path, Arc::clone(&state)).expect("start server");

    // Host 1 connects, then abruptly drops -> verify DesktopHost resume is forbidden!
    let mut host1 = RawPipeClient::connect(&sock_path).await;
    let init_host1 = pipe_handshake(
        &mut host1,
        ClientRole::DesktopHost,
        "host-h2a",
        None,
        "desktop-1",
    )
    .await;
    let host1_conn_id = init_host1.assigned_connection_id.clone();

    // Host 2 connects and preempts Host 1! Send a barrier RPC on Host 2 so `initialized`
    // (`activate_host`) has definitely settled on the server before asserting lease preemption.
    let mut host2 = RawPipeClient::connect(&sock_path).await;
    let init_host2 = pipe_handshake(
        &mut host2,
        ClientRole::DesktopHost,
        "host-h2a",
        None,
        "desktop-2",
    )
    .await;
    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_DAEMON_STATUS,
            Some(json!({})),
        ))
        .await;
    let host2_status: JsonRpcResponse =
        serde_json::from_value(host2.recv_text_json().await).expect("host2 status barrier");
    assert!(host2_status.error.is_none());

    // HostLease check rejects preempted Host 1's (epoch, connection_id) with Conflict, while Host 2 passes.
    let stale_lease_err = state
        .coordinator
        .require_active_host(init_host1.connection_epoch, &host1_conn_id)
        .expect_err("stale DesktopHost lease must be rejected");
    assert_eq!(stale_lease_err.kind, PortErrorKind::Conflict);
    state
        .coordinator
        .require_active_host(
            init_host2.connection_epoch,
            &init_host2.assigned_connection_id,
        )
        .expect("active Host 2 lease must succeed");

    // Preempted Host 1 cannot trigger server/shutdown either (closed on preempt or rejected with CONFLICT).
    let shutdown_frame = WireFrame::new(
        WireFrameKind::RpcJson,
        host1.alloc_seq(),
        host1.last_ack,
        0,
        None,
        serde_json::to_vec(&JsonRpcRequest::new(
            RequestId::Number(901),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "force": true })),
        ))
        .expect("encode shutdown"),
    )
    .encode()
    .expect("encode wire frame");
    if let Err(err) = host1.stream.write_all(&shutdown_frame).await {
        assert_eq!(err.kind(), std::io::ErrorKind::BrokenPipe);
    }
    let mut saw_host_preempted = false;
    while let Some(msg) = host1.recv_message().await {
        if msg.kind == WireFrameKind::RpcJson {
            if let Ok(note) = serde_json::from_slice::<JsonRpcNotification>(&msg.payload)
                && note.method == METHOD_HOST_PREEMPTED
            {
                saw_host_preempted = true;
            }
            if let Ok(resp) = serde_json::from_slice::<JsonRpcResponse>(&msg.payload)
                && resp.id == RequestId::Number(901)
            {
                assert_eq!(
                    resp.error.as_ref().map(|e| e.code),
                    Some(error_codes::CONFLICT),
                    "preempted DesktopHost must get CONFLICT on server/shutdown"
                );
            }
        }
    }
    assert!(
        saw_host_preempted,
        "preempted Host 1 must see host/preempted"
    );
    assert!(
        state.shutdown.shutdown_params().is_none(),
        "stale Host 1 must never trigger server shutdown"
    );
    drop(host1);

    // DesktopHost cannot resume after disconnect (resume disabled).
    let mut host_resume = RawPipeClient::connect(&sock_path).await;
    host_resume
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::DesktopHost,
                    token: "host-h2a".to_string(),
                    client_instance_id: "desktop-1".to_string(),
                    invocation_token: None,
                    capabilities: vec!["raw-pipe-v1".to_string()],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: Some(host1_conn_id),
                    last_ack_id: Some(0),
                })
                .expect("ser"),
            ),
        ))
        .await;
    let resume_resp: JsonRpcResponse =
        serde_json::from_value(host_resume.recv_text_json().await).expect("resume reject");
    assert_eq!(
        resume_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::CONFLICT)
    );
    drop(host_resume);

    // Mint UiClient tokens for multi-workspace & NeedsResync & >16 MiB tests.
    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(2),
            METHOD_UI_MINT_TOKEN,
            Some(json!({})),
        ))
        .await;
    let mint: UiMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host2.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");

    let mut ui_alpha = RawPipeClient::connect(&sock_path).await;
    pipe_handshake_with_opts(
        &mut ui_alpha,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-alpha",
        vec!["raw-pipe-v1".to_string()], // no cas-refs so >16 MiB inline ceiling triggers -32007
        None,
        None,
    )
    .await;

    let mut ui_beta = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui_beta,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-beta",
    )
    .await;

    // 3a. Retired DocLocalUpdate rejected with FORBIDDEN (-32002).
    let retired_seq = ui_alpha.alloc_seq();
    let retired_frame = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        retired_seq,
        ui_alpha.last_ack,
        1,
        Some(HybridFrameHeader {
            correlation_id: Some("retired-h2a".to_string()),
            workspace_id: Some("ws-alpha".to_string()),
            stream_key: Some("shared-doc".to_string()),
            ..HybridFrameHeader::default()
        }),
        b"bad".to_vec(),
    );
    ui_alpha.send_frame(&retired_frame).await;
    let retired_resp: JsonRpcResponse =
        serde_json::from_value(ui_alpha.recv_text_json().await).expect("retired resp");
    assert_eq!(
        retired_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN)
    );

    // 3b. >16 MiB message returns non-retryable PAYLOAD_TOO_LARGE (-32007), NOT -32001 BUSY.
    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(12),
            METHOD_RUNNER_MINT_TOKEN,
            Some(json!({ "workspaceId": "ws-huge", "sessionId": "s-huge", "turnId": "t-huge" })),
        ))
        .await;
    let huge_runner_mint: RunnerMintTokenResult = serde_json::from_value(
        serde_json::from_value::<JsonRpcResponse>(host2.recv_text_json().await)
            .expect("mint")
            .result
            .expect("res"),
    )
    .expect("decode");
    let mut runner_huge = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut runner_huge,
        ClientRole::AgentRunner,
        &huge_runner_mint.runner_token,
        huge_runner_mint.invocation_token.as_deref(),
        "runner-huge",
    )
    .await;
    runner_huge
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(12),
            METHOD_MCP_CALL_TOOL,
            Some(json!({ "toolName": "huge" })),
        ))
        .await;
    let huge_resp: JsonRpcResponse =
        serde_json::from_value(runner_huge.recv_text_json().await).expect("huge resp");
    let huge_err = huge_resp.error.expect("16MiB+ must fail");
    assert_eq!(huge_err.code, error_codes::PAYLOAD_TOO_LARGE);

    // Keep ui_beta alive as an idle slow client during bounded server/shutdown below.
    ui_beta
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(13),
            lody_app_protocol::METHOD_DAEMON_DEBUG_SNAPSHOT,
            Some(json!({})),
        ))
        .await;
    let _ = ui_beta.recv_text_json().await;

    // 4. Slow/idle clients still connected do NOT prevent bounded server/shutdown within drain_budget.
    host2
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(99),
            METHOD_SERVER_SHUTDOWN,
            Some(json!({ "reason": "user_exit", "force": true, "drainTimeoutMs": 150 })),
        ))
        .await;
    let ack_resp: JsonRpcResponse =
        serde_json::from_value(host2.recv_text_json().await).expect("shutdown ack");
    assert!(ack_resp.error.is_none());
    tokio::time::timeout(Duration::from_secs(2), server.wait_for_exit())
        .await
        .expect("server must exit within bounded drain_budget despite idle clients");
    assert!(!sock_path.exists());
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
    use lody_app_server::lock::DataDirLock;
    use lody_entry::{DaemonRunMetadata, LocalDaemonOptions, send_unix_http, serve_local_daemon};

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

fn drain_last_rpc_json_response(outbound: &OutboundQueue) -> JsonRpcResponse {
    let mut last = None;
    while let Some((action, _, _)) = outbound.pop_next_action() {
        if let lody_app_server::queue::QueuedOutboundAction::Wire(frame) = action
            && frame.kind == WireFrameKind::RpcJson
        {
            let resp: JsonRpcResponse =
                serde_json::from_slice(&frame.payload).expect("decode JsonRpcResponse");
            last = Some(resp);
        }
    }
    last.expect("expected at least one JsonRpcResponse frame")
}

#[tokio::test]
async fn i8_method_catalog_all_client_to_server_methods_dispatch_without_drift() {
    use lody_app_protocol::{METHOD_CATALOG, MethodDirection, is_handshake_method};
    use lody_app_server::router::{ConnectionDirective, ConnectionSession};

    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let server = build_default_server_state(
        dir.path().to_path_buf(),
        "host-secret".to_string(),
        None,
        clock.clone(),
        ids.clone(),
        Duration::from_secs(1),
    )
    .expect("server state");

    let (ui_tok, _) = server
        .tokens
        .mint_ui_token(ids.as_ref(), clock.as_ref(), None, None);
    let (runner_tok, _, _) =
        server
            .tokens
            .mint_runner_token(ids.as_ref(), clock.as_ref(), None, None);

    for (role, token) in [
        (ClientRole::DesktopHost, "host-secret".to_string()),
        (ClientRole::UiClient, ui_tok),
        (ClientRole::AgentRunner, runner_tok),
    ] {
        let outbound = Arc::new(OutboundQueue::new(OutboundQueueConfig::default()));
        let mut session = ConnectionSession::new(
            Arc::clone(&server),
            format!("conn-i8-{}", role.as_str()),
            false,
            Arc::clone(&outbound),
        );

        let init_req = serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role,
                    token,
                    client_instance_id: format!("inst-{}", role.as_str()),
                    invocation_token: None,
                    capabilities: vec![],
                    client_name: None,
                    client_version: None,
                    resume_connection_id: None,
                    last_ack_id: None,
                })
                .expect("init params"),
            ),
        ))
        .expect("init req json");
        assert_eq!(
            session.handle_text(&init_req).await,
            ConnectionDirective::Continue
        );
        let init_resp = drain_last_rpc_json_response(&outbound);
        assert!(init_resp.error.is_none());

        let initialized_note = serde_json::to_string(&JsonRpcNotification::new(
            METHOD_INITIALIZED,
            Some(
                serde_json::to_value(InitializedNotification::new(APP_PROTOCOL_VERSION, role))
                    .expect("initialized note"),
            ),
        ))
        .expect("initialized json");
        assert_eq!(
            session.handle_text(&initialized_note).await,
            ConnectionDirective::Continue
        );

        let mut req_num = 10i64;
        for desc in METHOD_CATALOG.iter().filter(|d| {
            matches!(d.direction, MethodDirection::ClientToServerRequest)
                && !is_handshake_method(d.method)
                && d.allowed_roles.contains(&role)
        }) {
            req_num += 1;
            let frame = serde_json::to_string(&JsonRpcRequest::new(
                RequestId::Number(req_num),
                desc.method,
                Some(json!({})),
            ))
            .expect("serialize request");
            let _ = session.handle_text(&frame).await;
            let resp = drain_last_rpc_json_response(&outbound);
            assert_eq!(resp.id, RequestId::Number(req_num));
            if let Some(err) = resp.error {
                assert_ne!(
                    err.code,
                    error_codes::METHOD_NOT_FOUND,
                    "method '{}' for {role:?} fell through to METHOD_NOT_FOUND",
                    desc.method
                );
                assert_ne!(
                    err.code,
                    error_codes::FORBIDDEN,
                    "catalog method '{}' for {role:?} was unexpectedly FORBIDDEN",
                    desc.method
                );
            }
        }
    }
}

#[tokio::test]
async fn port_error_not_found_and_retry_after_ms_propagate_through_router() {
    use lody_app_server::ports::AgentRunnerPort;
    use lody_app_server::router::{ConnectionDirective, ConnectionSession};
    use lody_ports::{ErrorCode, PortError, PortResult};

    struct ErrorInjectingAgentRunnerPort {
        inner: StubAgentRunnerPort,
    }

    #[async_trait::async_trait]
    impl AgentRunnerPort for ErrorInjectingAgentRunnerPort {
        async fn machine_rpc(
            &self,
            params: MachineRpcParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> PortResult<lody_app_protocol::MachineRpcResult> {
            self.inner.machine_rpc(params, scope).await
        }
        async fn mcp_list_tools(
            &self,
            params: McpListToolsParams,
        ) -> PortResult<lody_app_protocol::McpListToolsResult> {
            self.inner.mcp_list_tools(params).await
        }
        async fn mcp_call_tool(
            &self,
            params: McpCallToolParams,
        ) -> PortResult<lody_app_protocol::McpCallToolResult> {
            match params.tool_name.as_str() {
                "missing" => Err(PortError::new(PortErrorKind::NotFound, "session not found")),
                "rate_limit" => Err(PortError::with_code(ErrorCode::RateLimited, "slow down")
                    .with_retry_after(2500)),
                "archived" => Err(PortError::session_archived("sess-9")),
                _ => self.inner.mcp_call_tool(params).await,
            }
        }
        async fn session_call_tool(
            &self,
            params: SessionCallToolParams,
            scope: Option<&lody_app_protocol::RunnerInvocationScope>,
        ) -> PortResult<lody_app_protocol::SessionCallToolResult> {
            self.inner.session_call_tool(params, scope).await
        }
        async fn file_resolve_local(
            &self,
            params: FileResolveLocalParams,
        ) -> PortResult<lody_app_protocol::FileResolveLocalResult> {
            self.inner.file_resolve_local(params).await
        }
        async fn preview_endpoint_report(
            &self,
            params: PreviewEndpointReportParams,
        ) -> PortResult<lody_app_protocol::PreviewEndpointReportResult> {
            self.inner.preview_endpoint_report(params).await
        }
        async fn preview_endpoint_status(
            &self,
            params: PreviewEndpointStatusParams,
        ) -> PortResult<lody_app_protocol::PreviewEndpointStatusResult> {
            self.inner.preview_endpoint_status(params).await
        }
        async fn preview_endpoint_revoke(
            &self,
            params: PreviewEndpointRevokeParams,
        ) -> PortResult<lody_app_protocol::PreviewEndpointRevokeResult> {
            self.inner.preview_endpoint_revoke(params).await
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(StubLodyClientPort::new(clock.clone()));
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(ErrorInjectingAgentRunnerPort {
            inner: StubAgentRunnerPort::new(dir.path().to_path_buf()),
        }),
        clock: clock.clone(),
        ids: ids.clone(),
    });
    let server = lody_app_server::build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-secret".to_string(),
        None,
        ports,
        Duration::from_secs(1),
    )
    .expect("server state");
    let (runner_token, invocation_token, _) = server.tokens.mint_runner_token(
        ids.as_ref(),
        clock.as_ref(),
        Some(lody_app_protocol::RunnerInvocationScope {
            workspace_id: "ws-1".to_string(),
            session_id: "sess-1".to_string(),
            turn_id: Some("turn-1".to_string()),
        }),
        Some(60_000),
    );

    let outbound = Arc::new(OutboundQueue::new(OutboundQueueConfig::default()));
    let mut session = ConnectionSession::new(
        Arc::clone(&server),
        "conn-err-e2e".to_string(),
        false,
        Arc::clone(&outbound),
    );
    let init_req = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_INITIALIZE,
        Some(
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::AgentRunner,
                token: runner_token,
                client_instance_id: "inst-runner".to_string(),
                invocation_token,
                capabilities: vec![],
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
    let _ = drain_last_rpc_json_response(&outbound);
    let note = serde_json::to_string(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(
                APP_PROTOCOL_VERSION,
                ClientRole::AgentRunner,
            ))
            .expect("note"),
        ),
    ))
    .expect("note json");
    assert_eq!(
        session.handle_text(&note).await,
        ConnectionDirective::Continue
    );

    let call = |id: i64, tool_name: &str| {
        serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(id),
            METHOD_MCP_CALL_TOOL,
            Some(json!({ "toolName": tool_name })),
        ))
        .expect("req json")
    };

    let _ = session.handle_text(&call(10, "missing")).await;
    let err10 = drain_last_rpc_json_response(&outbound)
        .error
        .expect("err10");
    assert_eq!(err10.code, error_codes::NOT_FOUND);
    assert_ne!(err10.code, error_codes::METHOD_NOT_FOUND);
    assert_eq!(err10.data, Some(json!({ "code": "not_found" })));

    let _ = session.handle_text(&call(11, "rate_limit")).await;
    let err11 = drain_last_rpc_json_response(&outbound)
        .error
        .expect("err11");
    assert_eq!(err11.code, error_codes::BUSY);
    assert_eq!(
        err11.data,
        Some(json!({ "code": "rate_limited", "retryAfterMs": 2500 }))
    );

    let _ = session.handle_text(&call(12, "archived")).await;
    let err12 = drain_last_rpc_json_response(&outbound)
        .error
        .expect("err12");
    assert_eq!(err12.code, error_codes::CONFLICT);
    assert_eq!(err12.data, Some(json!({ "code": "session_archived" })));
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

#[path = "app_server_e2e/e2ee_at_rest_migration.rs"]
mod e2ee_at_rest_migration;

#[path = "app_server_e2e/reverse_rpc_dispatch.rs"]
mod reverse_rpc_dispatch;

#[path = "app_server_e2e/session_call_tool.rs"]
mod session_call_tool;
