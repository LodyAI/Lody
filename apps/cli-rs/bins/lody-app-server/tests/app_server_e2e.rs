#![forbid(unsafe_code)]

use lody_app_protocol::{
    APP_PROTOCOL_VERSION, CasBlobRef, ClientCommandDto, ClientExecuteParams, ClientRole,
    DaemonStartParams, DaemonStatusResult, DocBridgeNeedsResyncNotification, DocBridgeOpenParams,
    DocBridgeOpenResult, DocBridgeSubscribeParams, FileResolveLocalParams, HostAuthTokenParams,
    HostKekUnwrapParams, HostKekWrapParams, HostPasskeyAssertParams, HostPreemptedNotification,
    HybridFrameHeader, InitializeParams, InitializeResult, InitializedNotification,
    JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, MAX_WIRE_FRAME_PAYLOAD_BYTES,
    METHOD_CLIENT_EVENT, METHOD_CLIENT_EXECUTE, METHOD_CLIENT_SUBSCRIBE_EVENTS,
    METHOD_DAEMON_START, METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP, METHOD_DOC_BRIDGE_NEEDS_RESYNC,
    METHOD_DOC_BRIDGE_OPEN, METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, METHOD_FILE_RESOLVE_LOCAL,
    METHOD_HOST_AUTH_TOKEN, METHOD_HOST_KEK_UNWRAP, METHOD_HOST_KEK_WRAP,
    METHOD_HOST_PASSKEY_ASSERT, METHOD_HOST_PREEMPTED, METHOD_INITIALIZE, METHOD_INITIALIZED,
    METHOD_MACHINE_RPC, METHOD_MCP_CALL_TOOL, METHOD_MCP_LIST_TOOLS,
    METHOD_PREVIEW_ENDPOINT_REPORT, METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_STATUS,
    METHOD_PROFILE_SWITCH, METHOD_RUNNER_MINT_TOKEN, METHOD_SERVER_SHUTDOWN,
    METHOD_SESSION_CALL_TOOL, METHOD_UI_MINT_TOKEN, MachineRpcParams, McpCallToolParams,
    McpListToolsParams, OUTBOUND_BYTE_BUDGET_BYTES, PreviewEndpointReportParams,
    PreviewEndpointRevokeParams, PreviewEndpointStatusParams, ProfileSwitchParams,
    ReassembledWireMessage, RequestId, RunnerMintTokenParams, RunnerMintTokenResult,
    ServerShutdownDisposition, ServerShutdownParams, ServerShutdownReason, ServerShutdownResult,
    SessionCallToolParams, UiMintTokenParams, UiMintTokenResult, WIRE_FLAG_CAS_REF, WIRE_FLAG_FIN,
    WireFrame, WireFrameKind, WireFrameReassembler, WirePriority, error_codes,
    split_into_wire_chunks,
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

    async fn recv_binary_message(&mut self) -> ReassembledWireMessage {
        loop {
            let msg = self
                .recv_message()
                .await
                .expect("pipe closed unexpectedly while expecting binary frame");
            match msg.kind {
                WireFrameKind::DocOpenSnapshot
                | WireFrameKind::DocRemoteUpdate
                | WireFrameKind::DocLocalUpdate
                | WireFrameKind::EncryptedAttachmentChunk => return msg,
                WireFrameKind::Ping => {
                    let pong =
                        WireFrame::control(WireFrameKind::Pong, self.last_ack, None).expect("pong");
                    self.send_frame(&pong).await;
                }
                other => panic!("expected binary data frame, got {other:?}"),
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

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_CLIENT_SUBSCRIBE_EVENTS,
        Some(json!({})),
    ))
    .await;
    let sub_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("sub resp");
    assert!(sub_resp.error.is_none());

    // Host starts daemon -> emits ClientEvent pushed to UiClient over `client/event`.
    host.send_json(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_DAEMON_START,
        Some(json!({ "workspaceId": "ws-ui" })),
    ))
    .await;
    let _host_start_resp = host.recv_text_json().await;

    let pushed_event: JsonRpcNotification =
        serde_json::from_value(ui.recv_text_json().await).expect("pushed client/event");
    assert_eq!(pushed_event.method, METHOD_CLIENT_EVENT);

    // UiClient executes a permitted session command.
    ui.send_json(&JsonRpcRequest::new(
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
    ))
    .await;
    let exec_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("exec resp");
    assert!(
        exec_resp.error.is_none(),
        "exec error: {:?}",
        exec_resp.error
    );

    // 3. ExternalDocBridgePort raw 18-byte hybrid binary frame roundtrip (raw Vec<u8>, no base64).
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(5),
        METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
        Some(
            serde_json::to_value(DocBridgeSubscribeParams {
                workspace_id: WorkspaceId("ws-e2e".to_string()),
                doc_id: "doc-live-1".to_string(),
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let doc_sub_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("doc sub resp");
    assert!(doc_sub_resp.error.is_none());

    let raw_update = vec![0x01, 0x00, 0xFF, 0xFE, 0x7F, 0x80, 0x42];
    let local_bin = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        ui.alloc_seq(),
        ui.last_ack,
        2,
        Some(HybridFrameHeader {
            correlation_id: Some("upd-1".to_string()),
            workspace_id: Some("ws-e2e".to_string()),
            stream_key: Some("doc-live-1".to_string()),
            ..HybridFrameHeader::default()
        }),
        raw_update.clone(),
    );
    ui.send_frame(&local_bin).await;

    // Expect DocRemoteUpdate binary frame AND JSON-RPC ack for "upd-1" (in either arrival order).
    let mut got_remote_bin: Option<ReassembledWireMessage> = None;
    let mut got_upd_ack: Option<JsonRpcResponse> = None;
    while got_remote_bin.is_none() || got_upd_ack.is_none() {
        let msg = ui.recv_message().await.expect("pipe ended");
        match msg.kind {
            WireFrameKind::DocRemoteUpdate => {
                got_remote_bin = Some(msg);
            }
            WireFrameKind::RpcJson => {
                let parsed: JsonRpcResponse =
                    serde_json::from_slice(&msg.payload).expect("parse JsonRpcResponse");
                if parsed.id == RequestId::String("upd-1".to_string()) {
                    got_upd_ack = Some(parsed);
                }
            }
            other => panic!("unexpected wire message: {other:?}"),
        }
    }
    let remote_bin = got_remote_bin.expect("DocRemoteUpdate binary frame");
    assert_eq!(
        remote_bin
            .header
            .as_ref()
            .and_then(|h| h.workspace_id.as_deref()),
        Some("ws-e2e")
    );
    assert_eq!(
        remote_bin
            .header
            .as_ref()
            .and_then(|h| h.stream_key.as_deref()),
        Some("doc-live-1")
    );
    assert_eq!(remote_bin.payload, raw_update);
    let upd_ack = got_upd_ack.expect("upd-1 ack");
    assert!(upd_ack.error.is_none());

    // Now doc-bridge/open returns DocOpenSnapshot hybrid binary frame with raw bytes + JSON result.
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(6),
        METHOD_DOC_BRIDGE_OPEN,
        Some(
            serde_json::to_value(DocBridgeOpenParams {
                workspace_id: WorkspaceId("ws-e2e".to_string()),
                doc_id: "doc-live-1".to_string(),
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let mut got_snap: Option<ReassembledWireMessage> = None;
    let mut got_open_resp: Option<JsonRpcResponse> = None;
    while got_snap.is_none() || got_open_resp.is_none() {
        let msg = ui.recv_message().await.expect("pipe ended");
        match msg.kind {
            WireFrameKind::DocOpenSnapshot => got_snap = Some(msg),
            WireFrameKind::RpcJson => {
                let resp: JsonRpcResponse =
                    serde_json::from_slice(&msg.payload).expect("parse open resp");
                got_open_resp = Some(resp);
            }
            other => panic!("unexpected message: {other:?}"),
        }
    }
    let snap_bin = got_snap.expect("DocOpenSnapshot");
    assert_eq!(snap_bin.payload, raw_update);
    let open_res: DocBridgeOpenResult = serde_json::from_value(
        got_open_resp
            .expect("open resp")
            .result
            .expect("open result"),
    )
    .expect("decode");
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
    assert!(!dir.path().join("run").join("daemon.json").exists());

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

    // Also verify end-to-end over a real UDS socket: P2 snapshot chunks + P0 Ping/Stop.
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("hol.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let stub_client = Arc::new(StubLodyClientPort::new(clock.clone()));
    let large_doc = vec![0xABu8; MAX_WIRE_FRAME_PAYLOAD_BYTES * 6 + 500]; // ~384 KiB -> 7 chunks
    stub_client.stub_doc_bridge().seed_doc_in_workspace(
        &WorkspaceId("ws-hol".to_string()),
        "doc-hol",
        large_doc.clone(),
    );

    let client_port: Arc<dyn LodyClientPort> = stub_client;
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
    pipe_handshake_with_opts(
        &mut ui,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-hol",
        vec!["raw-pipe-v1".to_string()], // disable cas-refs so 384 KiB goes via 64 KiB chunks
        None,
        None,
    )
    .await;

    // Trigger P2 DocOpenSnapshot (7 chunks) and immediately send a P0 Ping!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(10),
        METHOD_DOC_BRIDGE_OPEN,
        Some(json!({ "workspaceId": "ws-hol", "docId": "doc-hol" })),
    ))
    .await;
    let ping = WireFrame::control(WireFrameKind::Ping, ui.last_ack, None).expect("ping");
    ui.send_frame(&ping).await;

    // Receive raw frames until both the P0 Pong and all 7 P2 chunks complete.
    let mut saw_pong = false;
    let mut reassembled_doc = None;
    let mut open_ok = false;
    while !saw_pong || reassembled_doc.is_none() || !open_ok {
        let raw = ui.recv_raw_wire_frame().await.expect("raw frame");
        if raw.kind == WireFrameKind::Pong {
            saw_pong = true;
        }
        if let Some(msg) = ui.reassembler.push(raw).expect("reassemble") {
            match msg.kind {
                WireFrameKind::DocOpenSnapshot => reassembled_doc = Some(msg.payload),
                WireFrameKind::RpcJson => {
                    let resp: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("resp");
                    if resp.id == RequestId::Number(10) {
                        assert!(resp.error.is_none());
                        open_ok = true;
                    }
                }
                WireFrameKind::Pong => saw_pong = true,
                other => panic!("unexpected {other:?}"),
            }
        }
    }
    assert_eq!(reassembled_doc.expect("doc payload"), large_doc);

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

    // 2. Real slow-consumer UDS socket test: client stops reading while server pushes snapshots/events
    // past the 16 MiB budget -> fails fast with -32001 Busy and never OOMs.
    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("run").join("budget.sock");
    let payload_1m = vec![0x77u8; 1024 * 1024]; // 1 MiB
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let stub_client = Arc::new(StubLodyClientPort::new(clock.clone()));
    stub_client.stub_doc_bridge().seed_doc_in_workspace(
        &WorkspaceId("ws-budget".to_string()),
        "doc-budget",
        payload_1m.clone(),
    );
    let client_port: Arc<dyn LodyClientPort> = Arc::clone(&stub_client) as Arc<dyn LodyClientPort>;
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
    pipe_handshake_with_opts(
        &mut ui,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "slow-ui",
        vec!["raw-pipe-v1".to_string()], // inline frames, no CAS bypass
        None,
        None,
    )
    .await;

    // Subscribe to doc updates, then DO NOT READ from `ui` while pushing 18 x 1 MiB updates
    // (> 16 MiB budget) + issuing a doc-bridge/open!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
        Some(json!({ "workspaceId": "ws-budget", "docId": "doc-budget" })),
    ))
    .await;
    let sub_ack: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("sub ack");
    assert!(sub_ack.error.is_none());

    // Push 18 x 1 MiB updates without reading `ui` at all.
    for _ in 0..18 {
        stub_client
            .stub_doc_bridge()
            .emit_remote_update_in_workspace(
                &WorkspaceId("ws-budget".to_string()),
                "doc-budget",
                payload_1m.clone(),
            );
        tokio::task::yield_now().await;
    }
    // Also send a doc-bridge/open request while the server's outbound queue is saturated.
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(42),
        METHOD_DOC_BRIDGE_OPEN,
        Some(json!({ "workspaceId": "ws-budget", "docId": "doc-budget" })),
    ))
    .await;

    // Now resume reading from `ui`: we must observe -32001 (BUSY) either via `server/overloaded`
    // or as the RPC error for id=42!
    let mut saw_busy_code = false;
    for _ in 0..64 {
        let Some(msg) = ui.recv_message().await else {
            break;
        };
        if msg.kind == WireFrameKind::RpcJson {
            let val: Value = serde_json::from_slice(&msg.payload).expect("json");
            if val.get("method").and_then(Value::as_str) == Some("server/overloaded")
                && val["params"]["code"].as_i64() == Some(error_codes::BUSY)
            {
                saw_busy_code = true;
                break;
            }
            if val.get("id") == Some(&json!(42))
                && val["error"]["code"].as_i64() == Some(error_codes::BUSY)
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
    let stub_client = Arc::new(StubLodyClientPort::new(clock.clone()));
    let client_port: Arc<dyn LodyClientPort> = Arc::clone(&stub_client) as Arc<dyn LodyClientPort>;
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

    // Connection 1: subscribe to doc-replay, receive and ack frames 1..=2, then observe frame 3
    // WITHOUT acking frames 3..=5 before abruptly dropping the UDS socket.
    let mut ui1 = RawPipeClient::connect(&sock_path).await;
    let init1 = pipe_handshake(
        &mut ui1,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-replay-1",
    )
    .await;
    let conn_id = init1.assigned_connection_id.clone();

    ui1.send_json(&JsonRpcRequest::new(
        RequestId::Number(10),
        METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
        Some(json!({ "workspaceId": "ws-replay", "docId": "doc-replay" })),
    ))
    .await;
    let sub_resp: JsonRpcResponse =
        serde_json::from_value(ui1.recv_text_json().await).expect("sub resp");
    assert!(sub_resp.error.is_none());

    // Emit updates #1 and #2 -> receive and ack them.
    stub_client
        .stub_doc_bridge()
        .emit_remote_update_in_workspace(
            &WorkspaceId("ws-replay".to_string()),
            "doc-replay",
            b"update-1".to_vec(),
        );
    stub_client
        .stub_doc_bridge()
        .emit_remote_update_in_workspace(
            &WorkspaceId("ws-replay".to_string()),
            "doc-replay",
            b"update-2".to_vec(),
        );
    let m1 = ui1.recv_binary_message().await;
    let m2 = ui1.recv_binary_message().await;
    assert_eq!(m1.payload, b"update-1");
    assert_eq!(m2.payload, b"update-2");
    let acked_seq = m2.seq_id;
    ui1.send_ack(acked_seq).await;

    // Deterministic barrier: Ping/Pong ensures the server processed Ack(acked_seq) before we emit #3..#5.
    ui1.send_frame(&WireFrame::control(WireFrameKind::Ping, acked_seq, None).expect("ping"))
        .await;
    let pong = ui1.recv_message().await.expect("pong");
    assert_eq!(pong.kind, WireFrameKind::Pong);

    // Emit updates #3, #4, #5; read #3 on client to prove server emitted them, DO NOT ACK, and drop!
    stub_client
        .stub_doc_bridge()
        .emit_remote_update_in_workspace(
            &WorkspaceId("ws-replay".to_string()),
            "doc-replay",
            b"update-3".to_vec(),
        );
    stub_client
        .stub_doc_bridge()
        .emit_remote_update_in_workspace(
            &WorkspaceId("ws-replay".to_string()),
            "doc-replay",
            b"update-4".to_vec(),
        );
    stub_client
        .stub_doc_bridge()
        .emit_remote_update_in_workspace(
            &WorkspaceId("ws-replay".to_string()),
            "doc-replay",
            b"update-5".to_vec(),
        );
    let m3 = ui1.recv_binary_message().await;
    assert_eq!(m3.payload, b"update-3");
    drop(ui1); // Abrupt UDS disconnect without WireFrameKind::Close!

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
                    role: ClientRole::UiClient,
                    token: mint.ui_token.clone(),
                    client_instance_id: "wrong-instance".to_string(),
                    invocation_token: None,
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
    let mut ui2 = RawPipeClient::connect(&sock_path).await;
    let init2 = pipe_handshake_with_opts(
        &mut ui2,
        ClientRole::UiClient,
        &mint.ui_token,
        None,
        "ui-replay-1",
        vec!["raw-pipe-v1".to_string()],
        Some(conn_id.clone()),
        Some(acked_seq),
    )
    .await;
    assert!(init2.resumed);
    assert_eq!(init2.assigned_connection_id, conn_id);
    assert_eq!(init2.replayed_frames, 3);

    let r3 = ui2.recv_binary_message().await;
    let r4 = ui2.recv_binary_message().await;
    let r5 = ui2.recv_binary_message().await;
    assert_eq!(r3.payload, b"update-3");
    assert_eq!(r4.payload, b"update-4");
    assert_eq!(r5.payload, b"update-5");
    assert!(r3.seq_id > acked_seq && r4.seq_id > r3.seq_id && r5.seq_id > r4.seq_id);

    // Explicit WireFrameKind::Close discards replay slot -> subsequent resume fails Conflict.
    ui2.send_close().await;
    let server_close = ui2.recv_message().await;
    assert!(
        server_close.is_none()
            || server_close
                .as_ref()
                .is_some_and(|m| m.kind == WireFrameKind::Close)
    );
    drop(ui2);

    let mut after_close = RawPipeClient::connect(&sock_path).await;
    after_close
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::UiClient,
                    token: mint.ui_token,
                    client_instance_id: "ui-replay-1".to_string(),
                    invocation_token: None,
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

    // 2. Submit DocLocalUpdate via WIRE_FLAG_CAS_REF (empty inline payload).
    let seq_upd = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::DocLocalUpdate,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_upd,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-upd-1".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("doc-cas-1".to_string()),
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
        "CAS update failed: {:?}",
        upd_resp.error
    );

    // 3. doc-bridge/open with `cas-refs` capability bypasses >1 MiB snapshot via CAS ref!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(20),
        METHOD_DOC_BRIDGE_OPEN,
        Some(json!({ "workspaceId": "ws-cas", "docId": "doc-cas-1" })),
    ))
    .await;
    let mut got_cas_snap: Option<CasBlobRef> = None;
    let mut got_open_resp: Option<DocBridgeOpenResult> = None;
    while got_cas_snap.is_none() || got_open_resp.is_none() {
        let msg = ui.recv_message().await.expect("msg");
        match msg.kind {
            WireFrameKind::DocOpenSnapshot => {
                assert_ne!(msg.flags & WIRE_FLAG_CAS_REF, 0);
                assert!(msg.payload.is_empty());
                let returned_ref = msg
                    .header
                    .expect("header")
                    .cas_ref
                    .expect("casRef on >1 MiB snapshot");
                let read_back = state
                    .cas
                    .read_verified_blob(&returned_ref)
                    .expect("verify returned CAS blob");
                assert_eq!(read_back, big_blob);
                got_cas_snap = Some(returned_ref);
            }
            WireFrameKind::RpcJson => {
                let resp: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("resp");
                assert!(resp.error.is_none());
                got_open_resp = Some(
                    serde_json::from_value(resp.result.expect("result")).expect("decode open"),
                );
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    assert_eq!(
        got_open_resp.expect("open res").snapshot_bytes,
        big_blob.len()
    );

    // 4. Negative security tests: traversal, outside path, symlink escape, bad permissions, sha256 tamper.
    // 4a. Path traversal (`..`) rejected.
    let seq_trav = ui.alloc_seq();
    ui.send_frame(&WireFrame {
        kind: WireFrameKind::DocLocalUpdate,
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
        kind: WireFrameKind::DocLocalUpdate,
        flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
        seq_id: seq_tamper,
        ack_id: ui.last_ack,
        stream_id: 1,
        header: Some(HybridFrameHeader {
            correlation_id: Some("cas-tamper".to_string()),
            workspace_id: Some("ws-cas".to_string()),
            stream_key: Some("doc-cas-1".to_string()),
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
                    }
                }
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
    let state = build_server_state_with_data_dir_and_ports(
        dir.path().to_path_buf(),
        "host-sec".to_string(),
        None,
        ports,
        Duration::from_millis(500),
    )
    .expect("build server state with LodyClientRuntime");
    let server = start_uds_server(&sock_path, state).expect("start server");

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

    ui.send_json(&JsonRpcRequest::new(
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
    ))
    .await;
    let pin_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("pin resp");
    assert!(pin_resp.error.is_none(), "pin error: {:?}", pin_resp.error);

    ui.send_json(&JsonRpcRequest::new(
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
    ))
    .await;
    let active_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("active resp");
    assert!(active_resp.error.is_none());

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(4),
        METHOD_DOC_BRIDGE_OPEN,
        Some(
            serde_json::to_value(DocBridgeOpenParams {
                workspace_id: WorkspaceId("ws-desktop".to_string()),
                doc_id: "today-u1-2026-12-11".to_string(),
            })
            .expect("serialize"),
        ),
    ))
    .await;
    let mut got_bin = false;
    let mut got_open_ok = false;
    while !got_bin || !got_open_ok {
        let msg = ui.recv_message().await.expect("msg");
        match msg.kind {
            WireFrameKind::DocOpenSnapshot => {
                assert_eq!(msg.payload, vec![0x10, 0x20, 0x30]);
                got_bin = true;
            }
            WireFrameKind::RpcJson => {
                let resp: JsonRpcResponse =
                    serde_json::from_slice(&msg.payload).expect("json resp");
                assert!(resp.error.is_none());
                got_open_ok = true;
            }
            _ => {}
        }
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
    use lody_app_protocol::ClientReplyDto;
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
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, MachineId, PortResult, UserId,
    };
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
                    }
                }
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

    let dir = tempfile::tempdir().expect("tempdir");
    fs::write(dir.path().join("notes.txt"), b"local note content").expect("write notes.txt");
    let sock_path = dir.path().join("run").join("assembled.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));

    let workspace_id = WorkspaceId("ws-m1b-t10".to_string());
    let machine_id = MachineId("machine-m1b-1".to_string());
    let hub = LoroEngineHub::in_memory(machine_id.clone());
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

    // 5. While agentSubsystem is disabled, UiClient TodayOutlineEngine & DocBridge work uninterrupted!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(30),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Workspace {
                    action: "pin_security_mode".to_string(),
                    workspace_id: Some(workspace_id.clone()),
                    payload: json!({ "mode": "plaintext" }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let pin_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("pin resp");
    assert!(pin_resp.error.is_none());

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(301),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Workspace {
                    action: "set_active".to_string(),
                    workspace_id: Some(workspace_id.clone()),
                    payload: json!({}),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let active_resp: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("active resp");
    assert!(
        active_resp.error.is_none(),
        "active err: {:?}",
        active_resp.error
    );

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(31),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "today".to_string(),
                    action: "open_page".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": workspace_id.0,
                        "userId": "u1",
                        "date": "2026-12-11",
                    }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let today_open: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("today open");
    assert!(
        today_open.error.is_none(),
        "today open err: {:?}",
        today_open.error
    );

    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(32),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Extended {
                    namespace: "today".to_string(),
                    action: "command".to_string(),
                    schema_version: 1,
                    payload: json!({
                        "workspaceId": workspace_id.0,
                        "userId": "u1",
                        "date": "2026-12-11",
                        "command": {
                            "type": "insertFirst",
                            "text": "Hello Today Outline",
                        }
                    }),
                },
            })
            .expect("ser"),
        ),
    ))
    .await;
    let today_cmd: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("today cmd");
    assert!(
        today_cmd.error.is_none(),
        "today cmd err: {:?}",
        today_cmd.error
    );
    let today_cmd_res: lody_app_protocol::ClientExecuteResult =
        serde_json::from_value(today_cmd.result.expect("today cmd result")).expect("decode");
    let ClientReplyDto::Json {
        data: today_data, ..
    } = today_cmd_res.reply
    else {
        panic!("expected json reply from today command");
    };
    assert_eq!(today_data["changed"], json!(true));
    assert_eq!(
        today_data["page"]["visible"][0]["text"],
        json!("Hello Today Outline")
    );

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
    // Seed cfg-sorbet-1 directly into Machine Flock via `state.agent_subsystem.active_runtime()`.
    let mut seed_flock =
        flock::Flock::create(flock::FormatConfig::v1(), "seed-peer").expect("flock");
    seed_flock
        .put(
            vec![json!("agentConfig"), json!("cfg-sorbet-1")],
            json!({
                "id": "cfg-sorbet-1",
                "machineId": machine_id.0,
                "cliType": "builtin",
                "agentType": "sorbet",
                "name": "Sorbet",
            }),
            None,
        )
        .expect("put");
    let bundle_val = serde_json::to_value(seed_flock.export_json(None, None, None)).expect("val");
    hub.import_room_delta(
        &workspace_id,
        &DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.0),
        },
        DataPlaneDelta::FlockJson { bundle: bundle_val },
    )
    .expect("seed cfg-sorbet-1");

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

    // UiClient DocBridge & Today continue uninterrupted after agentSubsystem disable!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(52),
        METHOD_DOC_BRIDGE_OPEN,
        Some(
            serde_json::to_value(DocBridgeOpenParams {
                workspace_id: workspace_id.clone(),
                doc_id: "today-u1-2026-12-11".to_string(),
            })
            .expect("ser"),
        ),
    ))
    .await;
    let mut got_bin = false;
    let mut got_ok = false;
    while !got_bin || !got_ok {
        let msg = ui.recv_message().await.expect("msg");
        match msg.kind {
            WireFrameKind::DocOpenSnapshot => {
                assert_eq!(msg.payload, vec![0xAA, 0xBB, 0xCC]);
                got_bin = true;
            }
            WireFrameKind::RpcJson => {
                let r: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("json");
                assert!(r.error.is_none());
                got_ok = true;
            }
            _ => {}
        }
    }

    server.shutdown().await;
    state.agent_subsystem.shutdown().await;
    repo_task.abort();
}

#[tokio::test]
async fn ui_client_18b_pipe_drives_real_loro_e2ee_runtime_with_reverse_kek_rpc() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use lody_app_protocol::{ClientEventDto, ClientEventKindDto, ClientReplyDto, E2eeStateDto};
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
                    }
                }
                _ => RpcResult::Ack {
                    tx_id: TxId(tx),
                    room_tx_id: TxId(tx),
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
    cfg.e2ee_blind_backend = Some(cloud);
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

    // 2. UiClient connects over 18B pipe and subscribes to E2EE events.
    let mut ui = RawPipeClient::connect(&sock_path).await;
    pipe_handshake(
        &mut ui,
        ClientRole::UiClient,
        &minted.ui_token,
        None,
        "ui-e2ee",
    )
    .await;
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(1),
        METHOD_CLIENT_SUBSCRIBE_EVENTS,
        Some(json!({ "filterCategories": ["e2ee"] })),
    ))
    .await;
    let _sub_ack = ui.recv_text_json().await;

    let ws = WorkspaceId("ws-e2ee-real".to_string());

    async fn ui_exec(
        ui: &mut RawPipeClient,
        id: i64,
        command: ClientCommandDto,
        seen_events: &mut Vec<ClientEventDto>,
    ) -> JsonRpcResponse {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(id),
            METHOD_CLIENT_EXECUTE,
            Some(serde_json::to_value(ClientExecuteParams { command }).expect("ser")),
        ))
        .await;
        loop {
            let val = ui.recv_text_json().await;
            if val.get("method").and_then(Value::as_str) == Some(METHOD_CLIENT_EVENT) {
                let note: JsonRpcNotification = serde_json::from_value(val).expect("note");
                let ev: ClientEventDto =
                    serde_json::from_value(note.params.expect("ev params")).expect("ev");
                seen_events.push(ev);
                continue;
            }
            return serde_json::from_value(val).expect("resp");
        }
    }

    let mut events = Vec::new();

    // Step A: get_state -> uninitialized.
    let st_resp = ui_exec(
        &mut ui,
        10,
        ClientCommandDto::E2ee {
            action: "get_state".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        st_resp.error.is_none(),
        "get_state err: {:?}",
        st_resp.error
    );
    let ClientReplyDto::Json { data: st_data, .. } = serde_json::from_value::<
        lody_app_protocol::ClientExecuteResult,
    >(st_resp.result.expect("st"))
    .expect("dec")
    .reply
    else {
        panic!("expected json");
    };
    assert_eq!(st_data["e2eeMode"], json!("loro_e2ee"));
    assert_eq!(st_data["phase"], json!("uninitialized"));

    // Step B: create_group -> triggers reverse host/kek-wrap on DesktopHost, zero raw KEK returned to UiClient!
    let create_resp = ui_exec(
        &mut ui,
        11,
        ClientCommandDto::E2ee {
            action: "create_group".to_string(),
            workspace_id: ws.clone(),
            payload: json!({ "userId": "user-e2ee-1" }),
        },
        &mut events,
    )
    .await;
    assert!(
        create_resp.error.is_none(),
        "create_group err: {:?}",
        create_resp.error
    );
    let create_raw_json = serde_json::to_string(&create_resp).expect("ser");
    for plain_kek in seen_plain_keks.lock().expect("keks").iter() {
        assert!(
            !create_raw_json.contains(plain_kek),
            "UiClient reply leaked raw KEK!"
        );
    }
    let ClientReplyDto::Json {
        data: create_data, ..
    } = serde_json::from_value::<lody_app_protocol::ClientExecuteResult>(
        create_resp.result.expect("create"),
    )
    .expect("dec")
    .reply
    else {
        panic!("expected json");
    };
    assert_eq!(create_data["state"]["phase"], json!("unlocked"));
    assert_eq!(create_data["state"]["initialized"], json!(true));
    assert!(wrap_calls.load(Ordering::SeqCst) >= 1);

    // Step C: sync_ledger & sync_envelopes.
    let sync_l = ui_exec(
        &mut ui,
        12,
        ClientCommandDto::E2ee {
            action: "sync_ledger".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        sync_l.error.is_none(),
        "sync_ledger err: {:?}",
        sync_l.error
    );

    let sync_e = ui_exec(
        &mut ui,
        13,
        ClientCommandDto::E2ee {
            action: "sync_envelopes".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        sync_e.error.is_none(),
        "sync_envelopes err: {:?}",
        sync_e.error
    );

    // Step D: lock -> workspace sync fails closed -> unlock via DesktopHost host/kek-unwrap reverse RPC!
    let lock_resp = ui_exec(
        &mut ui,
        14,
        ClientCommandDto::E2ee {
            action: "lock".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(lock_resp.error.is_none(), "lock err: {:?}", lock_resp.error);

    let locked_sync_err = ui_exec(
        &mut ui,
        15,
        ClientCommandDto::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        locked_sync_err.error.is_some(),
        "locked workspace sync must fail closed"
    );

    let unlock_resp = ui_exec(
        &mut ui,
        16,
        ClientCommandDto::E2ee {
            action: "unlock".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        unlock_resp.error.is_none(),
        "unlock err: {:?}",
        unlock_resp.error
    );
    let unlock_json = serde_json::to_string(&unlock_resp).expect("ser");
    for plain_kek in seen_plain_keks.lock().expect("keks").iter() {
        assert!(!unlock_json.contains(plain_kek), "unlock leaked raw KEK!");
    }
    assert!(unwrap_calls.load(Ordering::SeqCst) >= 1);

    // Step E: rewrap_kek -> allowed for UiClient and triggers reverse host/kek-wrap + host/kek-unwrap!
    let prev_wraps = wrap_calls.load(Ordering::SeqCst);
    let rewrap_resp = ui_exec(
        &mut ui,
        17,
        ClientCommandDto::E2ee {
            action: "rewrap_kek".to_string(),
            workspace_id: ws.clone(),
            payload: json!({ "newKeyId": "e2ee-dek-v2" }),
        },
        &mut events,
    )
    .await;
    assert!(
        rewrap_resp.error.is_none(),
        "rewrap_kek err: {:?}",
        rewrap_resp.error
    );
    assert!(wrap_calls.load(Ordering::SeqCst) > prev_wraps);
    let rewrap_json = serde_json::to_string(&rewrap_resp).expect("ser");
    for plain_kek in seen_plain_keks.lock().expect("keks").iter() {
        assert!(!rewrap_json.contains(plain_kek), "rewrap leaked raw KEK!");
    }

    // Step F: zero-key guard still rejects read_kek/unwrap_kek with -32002 FORBIDDEN.
    let leak_resp = ui_exec(
        &mut ui,
        18,
        ClientCommandDto::E2ee {
            action: "read_kek".to_string(),
            workspace_id: ws.clone(),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert_eq!(
        leak_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::FORBIDDEN)
    );

    // Step G: unlocked workspace sync & DocBridge 18B binary frame work seamlessly!
    let sync_ok = ui_exec(
        &mut ui,
        19,
        ClientCommandDto::Workspace {
            action: "sync".to_string(),
            workspace_id: Some(ws.clone()),
            payload: json!({}),
        },
        &mut events,
    )
    .await;
    assert!(
        sync_ok.error.is_none(),
        "unlocked sync err: {:?}",
        sync_ok.error
    );

    assert!(events.iter().any(|e| matches!(
        &e.kind,
        ClientEventKindDto::E2ee(E2eeStateDto::Locked { workspace_id }) if *workspace_id == ws
    )));
    assert!(events.iter().any(|e| matches!(
        &e.kind,
        ClientEventKindDto::E2ee(E2eeStateDto::Unlocked { workspace_id, .. }) if *workspace_id == ws
    )));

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
    for (req_id, action, payload) in [
        (10, "pin_security_mode", json!({ "mode": "plaintext" })),
        (11, "set_active", json!({})),
    ] {
        ui.send_json(&JsonRpcRequest::new(
            RequestId::Number(req_id),
            METHOD_CLIENT_EXECUTE,
            Some(
                serde_json::to_value(ClientExecuteParams {
                    command: ClientCommandDto::Workspace {
                        action: action.to_string(),
                        workspace_id: Some(ws_id.clone()),
                        payload,
                    },
                })
                .expect("ser"),
            ),
        ))
        .await;
        let resp: JsonRpcResponse =
            serde_json::from_value(ui.recv_text_json().await).expect("ws cmd resp");
        assert!(resp.error.is_none(), "{action} err: {:?}", resp.error);
    }

    // E2EE status query exercises real LoroE2eeRuntimeEngine on connected in-process RepoClient.
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(12),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::E2ee {
                    action: "status".to_string(),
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
    assert!(
        e2ee_resp.error.is_none(),
        "e2ee status err: {:?}",
        e2ee_resp.error
    );

    // Real ExternalDocBridgePort open -> DocLocalUpdate -> re-open roundtrip via RepoEngine::connect_in_process!
    ui.send_json(&JsonRpcRequest::new(
        RequestId::Number(13),
        METHOD_DOC_BRIDGE_OPEN,
        Some(json!({ "workspaceId": ws_id.0, "docId": "today-2026-12-12" })),
    ))
    .await;
    let mut initial_snap = None;
    let mut initial_resp = None;
    while initial_snap.is_none() || initial_resp.is_none() {
        let msg = ui.recv_message().await.expect("msg");
        match msg.kind {
            WireFrameKind::DocOpenSnapshot => initial_snap = Some(msg.payload),
            WireFrameKind::RpcJson => {
                let r: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("open json");
                if r.id == RequestId::Number(13) {
                    initial_resp = Some(r);
                }
            }
            _ => {}
        }
    }
    let snapshot_bytes = initial_snap.expect("initial Loro snapshot from in-process RepoEngine");
    assert!(!snapshot_bytes.is_empty());
    assert!(initial_resp.expect("initial open resp").error.is_none());

    // Apply those valid Loro bytes back through 18B DocLocalUpdate -> real RepoEngine in-process!
    let upd_seq = ui.alloc_seq();
    let local_upd_frame = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        upd_seq,
        ui.last_ack,
        1,
        Some(HybridFrameHeader {
            correlation_id: Some("inproc-upd".to_string()),
            workspace_id: Some(ws_id.0.clone()),
            stream_key: Some("today-2026-12-12".to_string()),
            ..HybridFrameHeader::default()
        }),
        snapshot_bytes.clone(),
    );
    ui.send_frame(&local_upd_frame).await;
    let upd_ack: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("upd ack");
    assert!(
        upd_ack.error.is_none(),
        "in-process DocLocalUpdate failed: {:?}",
        upd_ack.error
    );

    // Invalid non-Loro bytes sent to DocLocalUpdate are rejected by real RepoEngine (not stubbed!).
    let bad_seq = ui.alloc_seq();
    let bad_frame = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        bad_seq,
        ui.last_ack,
        1,
        Some(HybridFrameHeader {
            correlation_id: Some("inproc-bad".to_string()),
            workspace_id: Some(ws_id.0.clone()),
            stream_key: Some("today-2026-12-12".to_string()),
            ..HybridFrameHeader::default()
        }),
        b"not-valid-loro".to_vec(),
    );
    ui.send_frame(&bad_frame).await;
    let bad_ack: JsonRpcResponse =
        serde_json::from_value(ui.recv_text_json().await).expect("bad ack");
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
    // - DocLocalUpdate missing workspaceId rejected & multi-workspace isolation;
    // - RecvError::Lagged -> NeedsResync on both client/subscribe-events & doc-bridge/subscribe-updates;
    // - >16 MiB non-CAS snapshot returning -32007 PAYLOAD_TOO_LARGE;
    // - slow client bounded server/shutdown within drain_timeout_ms.
    let sock_path = dir.path().join("run").join("h2a.sock");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let stub_client = Arc::new(StubLodyClientPort::new(clock.clone()));
    let huge_doc = vec![0x44u8; 16 * 1024 * 1024 + 4096];
    stub_client.stub_doc_bridge().seed_doc_in_workspace(
        &WorkspaceId("ws-huge".to_string()),
        "doc-huge",
        huge_doc,
    );
    let client_port: Arc<dyn LodyClientPort> = Arc::clone(&stub_client) as Arc<dyn LodyClientPort>;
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

    // 3a. DocLocalUpdate without workspaceId rejected with INVALID_PARAMS (-32602).
    let missing_ws_seq = ui_alpha.alloc_seq();
    let missing_ws_frame = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        missing_ws_seq,
        ui_alpha.last_ack,
        1,
        Some(HybridFrameHeader {
            correlation_id: Some("missing-ws".to_string()),
            workspace_id: None,
            stream_key: Some("shared-doc".to_string()),
            ..HybridFrameHeader::default()
        }),
        b"bad".to_vec(),
    );
    ui_alpha.send_frame(&missing_ws_frame).await;
    let missing_ws_resp: JsonRpcResponse =
        serde_json::from_value(ui_alpha.recv_text_json().await).expect("missing ws resp");
    assert_eq!(
        missing_ws_resp.error.as_ref().map(|e| e.code),
        Some(error_codes::INVALID_PARAMS)
    );

    // 3b. Multi-workspace isolation for identical `docId = "shared-doc"`.
    ui_alpha
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(10),
            METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
            Some(json!({ "workspaceId": "ws-alpha", "docId": "shared-doc" })),
        ))
        .await;
    assert!(
        serde_json::from_value::<JsonRpcResponse>(ui_alpha.recv_text_json().await)
            .expect("sub alpha")
            .error
            .is_none()
    );
    ui_beta
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(11),
            METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
            Some(json!({ "workspaceId": "ws-beta", "docId": "shared-doc" })),
        ))
        .await;
    assert!(
        serde_json::from_value::<JsonRpcResponse>(ui_beta.recv_text_json().await)
            .expect("sub beta")
            .error
            .is_none()
    );

    let alpha_upd_seq = ui_alpha.alloc_seq();
    let alpha_upd_frame = WireFrame::new(
        WireFrameKind::DocLocalUpdate,
        alpha_upd_seq,
        ui_alpha.last_ack,
        2,
        Some(HybridFrameHeader {
            correlation_id: Some("alpha-upd".to_string()),
            workspace_id: Some("ws-alpha".to_string()),
            stream_key: Some("shared-doc".to_string()),
            ..HybridFrameHeader::default()
        }),
        b"alpha-only-bytes".to_vec(),
    );
    ui_alpha.send_frame(&alpha_upd_frame).await;
    let mut got_alpha_remote = false;
    let mut got_alpha_ack = false;
    while !got_alpha_remote || !got_alpha_ack {
        let msg = ui_alpha.recv_message().await.expect("alpha msg");
        match msg.kind {
            WireFrameKind::DocRemoteUpdate => {
                assert_eq!(
                    msg.header.as_ref().and_then(|h| h.workspace_id.as_deref()),
                    Some("ws-alpha")
                );
                assert_eq!(msg.payload, b"alpha-only-bytes");
                got_alpha_remote = true;
            }
            WireFrameKind::RpcJson => {
                let r: JsonRpcResponse = serde_json::from_slice(&msg.payload).expect("ack");
                assert!(r.error.is_none());
                got_alpha_ack = true;
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    // Emit update for ws-beta -> ui_beta receives it, proving channels are separated by workspaceId!
    stub_client
        .stub_doc_bridge()
        .emit_remote_update_in_workspace(
            &WorkspaceId("ws-beta".to_string()),
            "shared-doc",
            b"beta-only-bytes".to_vec(),
        );
    let beta_msg = ui_beta.recv_binary_message().await;
    assert_eq!(
        beta_msg
            .header
            .as_ref()
            .and_then(|h| h.workspace_id.as_deref()),
        Some("ws-beta")
    );
    assert_eq!(beta_msg.payload, b"beta-only-bytes");

    // 3c. >16 MiB message returns non-retryable PAYLOAD_TOO_LARGE (-32007), NOT -32001 BUSY.
    ui_alpha
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(12),
            METHOD_DOC_BRIDGE_OPEN,
            Some(json!({ "workspaceId": "ws-huge", "docId": "doc-huge" })),
        ))
        .await;
    let huge_resp: JsonRpcResponse =
        serde_json::from_value(ui_alpha.recv_text_json().await).expect("huge open resp");
    let huge_err = huge_resp.error.expect("16MiB+ must fail");
    assert_eq!(huge_err.code, error_codes::PAYLOAD_TOO_LARGE);

    // 3d. Broadcast Lagged -> NeedsResync on both `client/subscribe-events` and `doc-bridge/subscribe-updates`.
    ui_beta
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(20),
            METHOD_CLIENT_SUBSCRIBE_EVENTS,
            Some(json!({})),
        ))
        .await;
    assert!(
        serde_json::from_value::<JsonRpcResponse>(ui_beta.recv_text_json().await)
            .expect("client sub")
            .error
            .is_none()
    );
    for idx in 0..140 {
        stub_client.push_event(lody_client::ClientEventKind::Status(
            lody_client::ClientStatus::Ready {
                active_workspace: Some(WorkspaceId(format!("ws-{idx}"))),
            },
        ));
    }
    let mut saw_client_needs_resync = false;
    for _ in 0..145 {
        let msg = ui_beta.recv_message().await.expect("client event");
        if msg.kind == WireFrameKind::RpcJson
            && let Ok(note) = serde_json::from_slice::<JsonRpcNotification>(&msg.payload)
            && note.method == METHOD_CLIENT_EVENT
            && let Some(params) = note.params
            && let Ok(dto) = serde_json::from_value::<lody_app_protocol::ClientEventDto>(params)
            && let lody_app_protocol::ClientEventKindDto::NeedsResync {
                skipped_messages, ..
            } = dto.kind
        {
            assert!(skipped_messages > 0);
            saw_client_needs_resync = true;
            break;
        }
    }
    assert!(
        saw_client_needs_resync,
        "client/subscribe-events Lagged must emit NeedsResync"
    );

    // DocBridge Lagged -> `doc-bridge/needs-resync`.
    ui_alpha
        .send_json(&JsonRpcRequest::new(
            RequestId::Number(21),
            METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
            Some(json!({ "workspaceId": "ws-lag", "docId": "doc-lag" })),
        ))
        .await;
    assert!(
        serde_json::from_value::<JsonRpcResponse>(ui_alpha.recv_text_json().await)
            .expect("doc-lag sub")
            .error
            .is_none()
    );
    for seq in 0..72u8 {
        stub_client
            .stub_doc_bridge()
            .emit_remote_update_in_workspace(
                &WorkspaceId("ws-lag".to_string()),
                "doc-lag",
                vec![seq; 4],
            );
    }
    let mut saw_doc_needs_resync = false;
    for _ in 0..80 {
        let msg = ui_alpha.recv_message().await.expect("doc-lag msg");
        if msg.kind == WireFrameKind::RpcJson
            && let Ok(note) = serde_json::from_slice::<JsonRpcNotification>(&msg.payload)
            && note.method == METHOD_DOC_BRIDGE_NEEDS_RESYNC
            && let Some(params) = note.params
        {
            let parsed: DocBridgeNeedsResyncNotification =
                serde_json::from_value(params).expect("decode NeedsResync");
            assert_eq!(parsed.workspace_id.0, "ws-lag");
            assert_eq!(parsed.doc_id, "doc-lag");
            assert!(parsed.skipped_messages > 0);
            saw_doc_needs_resync = true;
            break;
        }
    }
    assert!(
        saw_doc_needs_resync,
        "doc-bridge/subscribe-updates Lagged must emit doc-bridge/needs-resync"
    );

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
    use lody_entry::{DaemonRunMetadata, send_unix_http, serve_local_daemon_with_remote_sync};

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
    let daemon_err = serve_local_daemon_with_remote_sync(
        dir.path(),
        home.path(),
        "lock-test",
        APP_SERVER_VERSION,
        false,
        stub_svc1,
        None,
        None,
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
        serve_local_daemon_with_remote_sync(
            &dd,
            &hh,
            "lock-test",
            APP_SERVER_VERSION,
            false,
            stub_svc2,
            None,
            None,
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
    let mut meta_opt = None;
    for _ in 0..500 {
        if let Some(m) = DaemonRunMetadata::read(dir.path()) {
            meta_opt = Some(m);
            break;
        }
        tokio::task::yield_now().await;
    }
    let meta = meta_opt.expect("daemon run metadata written");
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
    use lody_app_server::router::{ConnectionDirective, ConnectionSession};
    use lody_client::{
        ClientCommand, ClientEvent, ClientReply, ClientStartConfig, ExternalDocBridgePort,
    };
    use lody_ports::{ErrorCode, PortError, PortResult};

    struct ErrorInjectingClientPort {
        inner: StubLodyClientPort,
    }

    #[async_trait::async_trait]
    impl LodyClientPort for ErrorInjectingClientPort {
        async fn start(&self, config: ClientStartConfig) -> PortResult<()> {
            self.inner.start(config).await
        }
        async fn set_active(&self, workspace_id: Option<WorkspaceId>) -> PortResult<()> {
            self.inner.set_active(workspace_id).await
        }
        async fn stop(&self) -> PortResult<()> {
            self.inner.stop().await
        }
        async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
            match &command {
                ClientCommand::Session { action, .. } if action == "missing" => {
                    Err(PortError::new(PortErrorKind::NotFound, "session not found"))
                }
                ClientCommand::Session { action, .. } if action == "rate_limit" => {
                    Err(PortError::with_code(ErrorCode::RateLimited, "slow down")
                        .with_retry_after(2500))
                }
                ClientCommand::Session { action, .. } if action == "archived" => {
                    Err(PortError::session_archived("sess-9"))
                }
                _ => self.inner.execute(command).await,
            }
        }
        async fn subscribe_events(
            &self,
        ) -> PortResult<tokio::sync::broadcast::Receiver<ClientEvent>> {
            self.inner.subscribe_events().await
        }
        fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
            self.inner.doc_bridge()
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(ErrorInjectingClientPort {
        inner: StubLodyClientPort::new(clock.clone()),
    });
    let ports = Arc::new(AppServerPorts {
        client_port: Arc::clone(&client_port),
        host_control: Arc::new(DefaultHostControlPort::new(
            dir.path().to_path_buf(),
            client_port,
        )),
        agent_port: Arc::new(StubAgentRunnerPort::new(dir.path().to_path_buf())),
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
    let (ui_tok, _) = server
        .tokens
        .mint_ui_token(ids.as_ref(), clock.as_ref(), None, None);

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
                role: ClientRole::UiClient,
                token: ui_tok,
                client_instance_id: "inst-ui".to_string(),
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
                ClientRole::UiClient,
            ))
            .expect("note"),
        ),
    ))
    .expect("note json");
    assert_eq!(
        session.handle_text(&note).await,
        ConnectionDirective::Continue
    );

    let call = |id: i64, action: &str| {
        serde_json::to_string(&JsonRpcRequest::new(
            RequestId::Number(id),
            METHOD_CLIENT_EXECUTE,
            Some(
                serde_json::to_value(ClientExecuteParams {
                    command: ClientCommandDto::Session {
                        action: action.to_string(),
                        workspace_id: WorkspaceId("ws-1".to_string()),
                        session_id: None,
                        turn_id: None,
                        payload: json!({}),
                    },
                })
                .expect("params"),
            ),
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
                command: ClientCommandDto::Session {
                    action: "list".to_string(),
                    workspace_id: WorkspaceId("ws-1".to_string()),
                    session_id: None,
                    turn_id: None,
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
    use lody_client::{
        ClientCommand, ClientEvent, ClientReply, ClientStartConfig, ExternalDocBridgePort,
    };

    struct BlockingExecutePort {
        inner: StubLodyClientPort,
        entered_tx: tokio::sync::watch::Sender<bool>,
    }

    #[async_trait]
    impl LodyClientPort for BlockingExecutePort {
        async fn start(&self, config: ClientStartConfig) -> lody_ports::PortResult<()> {
            self.inner.start(config).await
        }
        async fn set_active(
            &self,
            workspace_id: Option<WorkspaceId>,
        ) -> lody_ports::PortResult<()> {
            self.inner.set_active(workspace_id).await
        }
        async fn stop(&self) -> lody_ports::PortResult<()> {
            self.inner.stop().await
        }
        async fn execute(&self, _command: ClientCommand) -> lody_ports::PortResult<ClientReply> {
            self.entered_tx.send_replace(true);
            std::future::pending().await
        }
        async fn subscribe_events(
            &self,
        ) -> lody_ports::PortResult<tokio::sync::broadcast::Receiver<ClientEvent>> {
            self.inner.subscribe_events().await
        }
        fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
            self.inner.doc_bridge()
        }
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
    let client_port: Arc<dyn LodyClientPort> = Arc::new(BlockingExecutePort {
        inner: StubLodyClientPort::new(Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>),
        entered_tx,
    });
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
        "host-c09".to_string(),
        None,
        ports,
        Duration::from_millis(200),
    )
    .expect("build state");

    // Mint a UI token so UiClient can reach client/execute.
    let (ui_token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        Some("main".to_string()),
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
                role: ClientRole::UiClient,
                token: ui_token,
                client_instance_id: "ui-c09".to_string(),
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

    // Send a request whose handler hangs forever in execute().
    let hang_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Session {
                    action: "list".to_string(),
                    workspace_id: WorkspaceId("ws-1".to_string()),
                    session_id: None,
                    turn_id: None,
                    payload: json!({}),
                },
            })
            .expect("ser exec"),
        ),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{hang_line}\n").as_bytes())
        .await
        .expect("write hang");

    // Wait until handler is actively blocked inside BlockingExecutePort::execute().
    tokio::time::timeout(
        Duration::from_secs(2),
        entered_rx.wait_for(|entered| *entered),
    )
    .await
    .expect("handler wait timeout")
    .expect("handler must enter execute()");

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
    use lody_client::{
        ClientCommand, ClientEvent, ClientReply, ClientStartConfig, ExternalDocBridgePort,
    };

    struct LargePayloadExecutePort {
        inner: StubLodyClientPort,
        blob_bytes: usize,
    }

    #[async_trait]
    impl LodyClientPort for LargePayloadExecutePort {
        async fn start(&self, config: ClientStartConfig) -> lody_ports::PortResult<()> {
            self.inner.start(config).await
        }
        async fn set_active(
            &self,
            workspace_id: Option<WorkspaceId>,
        ) -> lody_ports::PortResult<()> {
            self.inner.set_active(workspace_id).await
        }
        async fn stop(&self) -> lody_ports::PortResult<()> {
            self.inner.stop().await
        }
        async fn execute(&self, _command: ClientCommand) -> lody_ports::PortResult<ClientReply> {
            Ok(ClientReply::Json {
                schema_version: 1,
                data: json!({
                    "ok": true,
                    "blob": "z".repeat(self.blob_bytes),
                }),
            })
        }
        async fn subscribe_events(
            &self,
        ) -> lody_ports::PortResult<tokio::sync::broadcast::Receiver<ClientEvent>> {
            self.inner.subscribe_events().await
        }
        fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
            self.inner.doc_bridge()
        }
    }

    const BLOB_BYTES: usize = 150 * 1024;
    let dir = tempfile::tempdir().expect("tempdir");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    let client_port: Arc<dyn LodyClientPort> = Arc::new(LargePayloadExecutePort {
        inner: StubLodyClientPort::new(Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>),
        blob_bytes: BLOB_BYTES,
    });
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
        "host-a2-2".to_string(),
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
                role: ClientRole::UiClient,
                token: ui_token,
                client_instance_id: "ui-a2-2".to_string(),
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

    let exec_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(2),
        METHOD_CLIENT_EXECUTE,
        Some(
            serde_json::to_value(ClientExecuteParams {
                command: ClientCommandDto::Session {
                    action: "list".to_string(),
                    workspace_id: WorkspaceId("ws-a2-2".to_string()),
                    session_id: None,
                    turn_id: None,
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
    let result: lody_app_protocol::ClientExecuteResult =
        serde_json::from_value(large_reply.result.expect("result"))
            .expect("parse ClientExecuteResult");
    match result.reply {
        lody_app_protocol::ClientReplyDto::Json { data, .. } => {
            assert_eq!(data["blob"].as_str().map(str::len), Some(BLOB_BYTES));
        }
        other => panic!("expected ClientReplyDto::Json, got {other:?}"),
    }

    // Verify a follow-up request arrives cleanly on the very next NDJSON line (no leftover fragments).
    let sub_line = serde_json::to_string(&JsonRpcRequest::new(
        RequestId::Number(3),
        METHOD_CLIENT_SUBSCRIBE_EVENTS,
        Some(json!({})),
    ))
    .expect("json");
    cli_write
        .write_all(format!("{sub_line}\n").as_bytes())
        .await
        .expect("write subscribe");
    cli_write.flush().await.expect("flush subscribe");

    let sub_reply_line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
        .await
        .expect("timeout waiting for subscribe reply")
        .expect("read subscribe")
        .expect("some subscribe");
    let sub_reply: JsonRpcResponse =
        serde_json::from_str(&sub_reply_line).expect("parse follow-up subscribe response");
    assert_eq!(sub_reply.id, RequestId::Number(3));
    assert!(
        sub_reply.error.is_none(),
        "unexpected error: {:?}",
        sub_reply.error
    );

    cli_write.shutdown().await.expect("shutdown write");
    drop(cli_write);
    drop(lines);
    srv_task.await.expect("srv join").expect("srv ok");
}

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
                use_worktree: false,
                adapter_id: "custom".to_string(),
                custom_acp: Some(CustomCommandSpec {
                    command: acp_bin,
                    args: vec![event_log.to_string_lossy().into_owned()],
                }),
                mcp_server_ids: Vec::new(),
                prompt: format!("[SCRIPTED:HOLD:{}]", barrier_dir.display()),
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
                    use_worktree: false,
                    adapter_id: "custom".to_string(),
                    custom_acp: Some(CustomCommandSpec {
                        command: acp_bin.clone(),
                        args: vec![event_log.to_string_lossy().into_owned()],
                    }),
                    mcp_server_ids: Vec::new(),
                    prompt: format!("[SCRIPTED:HOLD:{}]", sess_barrier.display()),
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
                use_worktree: false,
                adapter_id: "custom".to_string(),
                custom_acp: Some(CustomCommandSpec {
                    command: acp_bin,
                    args: vec![local_log.to_string_lossy().into_owned()],
                }),
                mcp_server_ids: Vec::new(),
                prompt: format!("[SCRIPTED:HOLD:{}]", local_barrier.display()),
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
