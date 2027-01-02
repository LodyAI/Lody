#![forbid(unsafe_code)]

pub(crate) use lody_app_protocol::{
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
    METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_STATUS, METHOD_RUNNER_MINT_TOKEN,
    METHOD_SERVER_SHUTDOWN, METHOD_SESSION_CALL_TOOL, METHOD_UI_MINT_TOKEN, MachineRpcParams,
    McpCallToolParams, McpListToolsParams, OUTBOUND_BYTE_BUDGET_BYTES, PreviewEndpointReportParams,
    PreviewEndpointRevokeParams, PreviewEndpointStatusParams, ReassembledWireMessage, RequestId,
    RunnerMintTokenParams, RunnerMintTokenResult, ServerShutdownDisposition, ServerShutdownParams,
    ServerShutdownReason, ServerShutdownResult, SessionCallToolParams, UiMintTokenParams,
    UiMintTokenResult, WIRE_FLAG_CAS_REF, WIRE_FLAG_FIN, WireFrame, WireFrameKind,
    WireFrameReassembler, WirePriority, error_codes, split_into_wire_chunks,
};
pub(crate) use lody_app_server::ports::{
    AppServerPorts, DefaultHostControlPort, RemoteDesktopHostBridge, StubAgentRunnerPort,
    StubLodyClientPort,
};
pub(crate) use lody_app_server::queue::{
    OutboundEnqueueError, OutboundMessageSpec, OutboundQueue, OutboundQueueConfig,
};
pub(crate) use lody_app_server::router::AppServerState;
pub(crate) use lody_app_server::transport::{
    AppServerEndpointMetadata, serve_ndjson_stream, start_uds_server,
};
pub(crate) use lody_app_server::{APP_SERVER_VERSION, build_default_server_state};
pub(crate) use lody_client::LodyClientPort;
pub(crate) use lody_ports::{PortErrorKind, SequentialIdGenerator, VirtualClock, WorkspaceId};
pub(crate) use lody_runtime::lock::ERROR_CODE_LOCKED_SAME_OR_NEWER;
pub(crate) use serde_json::{Value, json};
pub(crate) use std::fs;
pub(crate) use std::io::{BufRead, BufReader, Write};
pub(crate) use std::process::{Command, Stdio};
pub(crate) use std::sync::Arc;
pub(crate) use std::time::Duration;
pub(crate) use tokio::io::{
    AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader as TokioBufReader,
};
pub(crate) use tokio::net::UnixStream;

pub(crate) struct RawPipeClient {
    pub(crate) stream: UnixStream,
    pub(crate) buf: Vec<u8>,
    pub(crate) reassembler: WireFrameReassembler,
    pub(crate) next_seq: u32,
    pub(crate) last_ack: u32,
}

impl RawPipeClient {
    pub(crate) async fn connect(socket_path: &std::path::Path) -> Self {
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

    pub(crate) fn alloc_seq(&mut self) -> u32 {
        self.next_seq += 1;
        self.next_seq
    }

    pub(crate) async fn send_frame(&mut self, frame: &WireFrame) {
        let encoded = frame.encode().expect("encode wire frame");
        self.stream
            .write_all(&encoded)
            .await
            .expect("write wire frame");
        self.stream.flush().await.expect("flush wire frame");
    }

    pub(crate) async fn send_json<T: serde::Serialize>(&mut self, value: &T) {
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

    pub(crate) async fn send_ack(&mut self, ack_id: u32) {
        let frame = WireFrame::control(WireFrameKind::Ack, ack_id, None).expect("ack frame");
        self.send_frame(&frame).await;
    }

    pub(crate) async fn send_close(&mut self) {
        let frame = WireFrame::control(WireFrameKind::Close, self.last_ack, None).expect("close");
        self.send_frame(&frame).await;
    }

    pub(crate) async fn recv_raw_wire_frame(&mut self) -> Option<WireFrame> {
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
            let read = tokio::time::timeout(Duration::from_secs(3), self.stream.read(&mut scratch))
                .await
                .expect("timeout reading raw wire frame");
            let n = match read {
                Ok(n) => n,
                // A server that closes with unread client bytes resets the socket instead of EOF.
                Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset => 0,
                Err(err) => panic!("read UDS stream: {err:?}"),
            };
            if n == 0 {
                return None;
            }
            self.buf.extend_from_slice(&scratch[..n]);
        }
    }

    pub(crate) async fn recv_message(&mut self) -> Option<ReassembledWireMessage> {
        loop {
            let frame = self.recv_raw_wire_frame().await?;
            if let Some(msg) = self.reassembler.push(frame).expect("reassemble wire frame") {
                return Some(msg);
            }
        }
    }

    pub(crate) async fn recv_text_json(&mut self) -> Value {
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

pub(crate) async fn pipe_handshake(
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
pub(crate) async fn pipe_handshake_with_opts(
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

pub(crate) fn test_server_state(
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

pub(crate) fn drain_last_rpc_json_response(outbound: &OutboundQueue) -> JsonRpcResponse {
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
