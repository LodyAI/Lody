#![cfg(feature = "desktop-next")]
#![forbid(unsafe_code)]

use lody_app_protocol::next::{
    AttachCapabilities, CallCancelResult, Error as NextError, SessionFactsResult,
    TurnOrderResult, TurnOrdering, WatchCloseResult, WorkspaceAttachResult, WorkspaceDetachResult,
};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonStartParams, InitializeParams, InitializeResult,
    InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
    METHOD_CALL_CANCEL, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_INPUT_SUBMIT,
    METHOD_SCOPE_INVALIDATED, METHOD_TURN_STOP, METHOD_VIEW_ACK, METHOD_VIEW_CHANGED,
    METHOD_VIEW_READ, METHOD_VIEW_WATCH, METHOD_WATCH_CLOSE, METHOD_WORKSPACE_ATTACH,
    METHOD_WORKSPACE_DETACH, RequestId, WireFrame, WireFrameKind, WireFrameReassembler,
    error_codes, split_into_wire_chunks,
};
use lody_app_server::transport::start_uds_server;
use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_env::{HostEnv, keys};
use lody_ports::{SequentialIdGenerator, VirtualClock};
use serde_json::{Value, json};
use std::fs;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

struct Pipe {
    stream: UnixStream,
    buf: Vec<u8>,
    reassembler: WireFrameReassembler,
    seq: u32,
    ack: u32,
}

impl Pipe {
    async fn connect(path: &std::path::Path) -> Self {
        Self {
            stream: UnixStream::connect(path).await.expect("connect"),
            buf: Vec::with_capacity(8192),
            reassembler: WireFrameReassembler::new(),
            seq: 0,
            ack: 0,
        }
    }

    async fn send<T: serde::Serialize>(&mut self, msg: &T) {
        let payload = serde_json::to_vec(msg).expect("encode json");
        self.seq += 1;
        let seq = self.seq;
        let chunks =
            split_into_wire_chunks(WireFrameKind::RpcJson, 0, 1, self.ack, None, &payload, || seq)
                .expect("chunk");
        for chunk in chunks {
            let bytes = chunk.encode().expect("encode frame");
            self.stream.write_all(&bytes).await.expect("write");
        }
        self.stream.flush().await.expect("flush");
    }

    async fn recv_json(&mut self) -> Value {
        let mut scratch = [0u8; 8192];
        loop {
            while let Some((frame, used)) =
                WireFrame::try_decode_prefix(&self.buf).expect("decode prefix")
            {
                self.buf.drain(..used);
                if frame.seq_id > self.ack {
                    self.ack = frame.seq_id;
                }
                if let Some(msg) = self.reassembler.push(frame).expect("push") {
                    if msg.kind == WireFrameKind::RpcJson {
                        return serde_json::from_slice(&msg.payload).expect("parse json");
                    }
                    if msg.kind == WireFrameKind::Ping {
                        let pong =
                            WireFrame::control(WireFrameKind::Pong, self.ack, None).expect("pong");
                        self.stream
                            .write_all(&pong.encode().expect("encode pong"))
                            .await
                            .expect("write pong");
                    }
                }
            }
            let n = tokio::time::timeout(Duration::from_secs(5), self.stream.read(&mut scratch))
                .await
                .expect("recv timeout")
                .expect("read");
            assert!(n > 0, "unexpected EOF");
            self.buf.extend_from_slice(&scratch[..n]);
        }
    }

    async fn request(&mut self, id: RequestId, method: &str, params: Value) -> Value {
        self.send(&JsonRpcRequest::new(id.clone(), method, Some(params)))
            .await;
        loop {
            let msg = self.recv_json().await;
            if msg.get("method").is_some() {
                continue;
            }
            assert_eq!(msg["id"], serde_json::to_value(&id).expect("id json"));
            return msg;
        }
    }

    async fn close(mut self) {
        let frame = WireFrame::control(WireFrameKind::Close, self.ack, None).expect("close");
        self.stream
            .write_all(&frame.encode().expect("encode close"))
            .await
            .expect("write close");
        self.stream.flush().await.expect("flush close");
    }
}

async fn handshake(pipe: &mut Pipe, token: &str) {
    let reply = pipe
        .request(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::UiClient,
                token: token.to_owned(),
                client_instance_id: "canon-ui-test".to_owned(),
                invocation_token: None,
                capabilities: vec!["raw-pipe-v1".to_owned()],
                client_name: Some("test".to_owned()),
                client_version: Some("0.1.0".to_owned()),
                resume_connection_id: None,
                last_ack_id: None,
            })
            .expect("init params"),
        )
        .await;
    let resp: JsonRpcResponse = serde_json::from_value(reply).expect("init resp");
    assert!(resp.error.is_none(), "{resp:?}");
    let init: InitializeResult =
        serde_json::from_value(resp.result.expect("result")).expect("init result");
    assert_eq!(init.role, ClientRole::UiClient);
    pipe.send(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(
                APP_PROTOCOL_VERSION,
                ClientRole::UiClient,
            ))
            .expect("initialized"),
        ),
    ))
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn canonical_ui_methods_flow_without_next_ready_and_return_real_jsonrpc_errors() {
    let tmp = tempfile::tempdir().expect("tmp");
    let dir = tmp.path().join("d");
    let env = HostEnv::from_lookup(|key| match key {
        keys::HOME => Some(tmp.path().to_string_lossy().into_owned()),
        keys::LODY_DATA_DIR => Some(dir.to_string_lossy().into_owned()),
        keys::LODY_PLATFORM => Some("local".to_owned()),
        keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
        keys::USER => Some("tester".to_owned()),
        _ => None,
    })
    .expect("env");
    let mut cfg = AppServerAssemblyConfig::new(
        dir.clone(),
        "host-canonical".to_owned(),
        None,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
        Arc::new(SequentialIdGenerator::new(1)),
    );
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.host_env = Some(env);
    cfg.daemon_config.enable_local_ipc = false;
    let state = Box::pin(build_assembled_server_state(cfg))
        .await
        .expect("assemble");
    let identity = dir.join("local-identity.json");
    fs::write(&identity, br#"{"userId":"local:owner"}"#).expect("write identity");
    fs::write(
        dir.join("workspace-catalog.json"),
        br#"{"workspaces":[{"workspaceId":"lw_canon","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("write catalog");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start daemon");

    let socket = tmp.path().join("canon.sock");
    let server = start_uds_server(&socket, Arc::clone(&state)).expect("uds server");
    let (token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Pipe::connect(&socket).await;
    handshake(&mut ui, &token).await;

    // Unauthorized explicit workspace fails with a real JSON-RPC error (no pseudo-success).
    let bad_attach = ui
        .request(
            RequestId::Number(2),
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": "lw_forbidden" }),
        )
        .await;
    assert!(bad_attach.get("result").is_none(), "{bad_attach}");
    assert!(
        matches!(
            bad_attach["error"]["code"].as_i64(),
            Some(error_codes::UNAUTHORIZED | error_codes::FORBIDDEN | error_codes::NOT_FOUND | error_codes::CONFLICT | error_codes::UNAVAILABLE)
        ),
        "{bad_attach}"
    );
    assert_eq!(bad_attach["error"]["data"]["retryable"], false);

    // Attach succeeds and advertises canonical capabilities.
    let attach_msg = ui
        .request(
            RequestId::Number(3),
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": "lw_canon" }),
        )
        .await;
    assert!(attach_msg.get("error").is_none(), "{attach_msg}");
    let attached: WorkspaceAttachResult =
        serde_json::from_value(attach_msg["result"].clone()).expect("attach result");
    assert_eq!(attached.workspace_id.0, "lw_canon");
    assert_eq!(
        attached.capabilities,
        AttachCapabilities {
            page_replace: true,
            view_delta: Some(1),
            turn_stop: true,
            input_submit: true,
            input_receipt: true,
            range_read: true,
            replace_watch: true,
        }
    );

    // Non-numeric view/watch ID is rejected with INVALID_PARAMS (-32602).
    let bad_watch_id = ui
        .request(
            RequestId::String("w-str".to_owned()),
            METHOD_VIEW_WATCH,
            json!({
                "query": { "kind": "badge", "workspaceId": "lw_canon" },
                "window": { "at": "tail", "rows": 1, "bytes": 4096 },
                "push": { "frames": 1, "bytes": 4096, "replace": true }
            }),
        )
        .await;
    assert_eq!(bad_watch_id["error"]["code"], error_codes::INVALID_PARAMS);

    // Canonical view/watch returns initial Snapshot without requiring nextReady.
    let watch_msg = ui
        .request(
            RequestId::Number(10),
            METHOD_VIEW_WATCH,
            json!({
                "query": { "kind": "badge", "workspaceId": "lw_canon" },
                "window": { "at": "tail", "rows": 1, "bytes": 4096 },
                "push": { "frames": 2, "bytes": 4096, "replace": true }
            }),
        )
        .await;
    assert!(watch_msg.get("error").is_none(), "{watch_msg}");
    assert_eq!(watch_msg["result"]["scopeId"], attached.scope_id.0);
    assert_eq!(watch_msg["result"]["page"]["items"][0]["id"], "badge");

    // One-way view/ack notification is accepted without response.
    ui.send(&JsonRpcNotification::new(
        METHOD_VIEW_ACK,
        Some(json!({ "watchId": 10, "seenSeq": 0, "revision": 1 })),
    ))
    .await;

    // Position::Head read on Sessions works cleanly.
    let head_read = ui
        .request(
            RequestId::Number(11),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "sessions",
                    "workspaceId": "lw_canon",
                    "filter": { "search": "", "archived": false },
                    "sort": "updated",
                    "group": "none"
                },
                "window": { "at": "head", "rows": 10, "bytes": 16384 }
            }),
        )
        .await;
    assert!(head_read.get("error").is_none(), "{head_read}");
    assert!(head_read["result"]["page"]["before"].is_null());

    // call/cancel validates ID and returns CallCancelResult.
    let bad_cancel = ui
        .request(RequestId::Number(12), METHOD_CALL_CANCEL, json!({ "id": 0 }))
        .await;
    assert_eq!(bad_cancel["error"]["code"], error_codes::INVALID_PARAMS);

    let miss_cancel = ui
        .request(
            RequestId::Number(13),
            METHOD_CALL_CANCEL,
            json!({ "id": 9999 }),
        )
        .await;
    let cancel_res: CallCancelResult =
        serde_json::from_value(miss_cancel["result"].clone()).expect("cancel result");
    assert!(!cancel_res.accepted);

    // watch/close is idempotent and returns { closed: true }.
    for req_id in [14, 15] {
        let close_msg = ui
            .request(
                RequestId::Number(req_id),
                METHOD_WATCH_CLOSE,
                json!({ "watchId": 10 }),
            )
            .await;
        let closed: WatchCloseResult =
            serde_json::from_value(close_msg["result"].clone()).expect("close result");
        assert!(closed.closed);
    }

    // input/submit & turn/stop return real JSON-RPC errors with reconciliation key.
    let bad_submit = ui
        .request(
            RequestId::Number(16),
            METHOD_INPUT_SUBMIT,
            json!({
                "target": {
                    "workspaceId": "lw_canon",
                    "sessionId": "s-1",
                    "machineId": attached.machine_id.0
                },
                "inputId": "in-1",
                "text": "   ",
                "mode": "send"
            }),
        )
        .await;
    assert_eq!(
        bad_submit["error"]["code"],
        NextError::InvalidRequest.to_jsonrpc_code()
    );
    assert_eq!(bad_submit["error"]["data"]["key"]["inputId"], "in-1");

    let foreign_stop = ui
        .request(
            RequestId::Number(17),
            METHOD_TURN_STOP,
            json!({
                "target": {
                    "workspaceId": "lw_canon",
                    "sessionId": "s-1",
                    "machineId": "other-machine"
                },
                "expectedTurnId": "t-1"
            }),
        )
        .await;
    assert_eq!(
        foreign_stop["error"]["code"],
        NextError::Unauthorized.to_jsonrpc_code()
    );
    assert_eq!(
        foreign_stop["error"]["data"]["key"]["expectedTurnId"],
        "t-1"
    );

    // PointQuery::TurnOrder & SessionFacts return unauthorized for foreign workspace.
    let foreign_order = ui
        .request(
            RequestId::Number(18),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "turnOrder",
                    "workspaceId": "lw_other",
                    "sessionId": "s-1",
                    "left": "a",
                    "right": "b"
                }
            }),
        )
        .await;
    assert_eq!(foreign_order["error"]["code"], error_codes::UNAUTHORIZED);

    let foreign_facts = ui
        .request(
            RequestId::Number(19),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "sessionFacts",
                    "workspaceId": "lw_other",
                    "sessionId": "s-1"
                }
            }),
        )
        .await;
    assert_eq!(foreign_facts["error"]["code"], error_codes::UNAUTHORIZED);

    // Also verify TurnOrderResult / SessionFactsResult deserialize shape compiles cleanly.
    let _: TurnOrderResult = TurnOrderResult {
        ordering: TurnOrdering::Unknown,
    };
    let facts: SessionFactsResult = serde_json::from_value(json!({
        "sessionId": "s-1",
        "turnCount": 0,
        "editedFileCount": 0,
        "sync": "local",
        "coverage": "complete"
    }))
    .expect("session facts deserialize");
    assert_eq!(facts.session_id.0, "s-1");
    assert_eq!(facts.turn_count, 0);

    // Owner switch triggers top-level P0 scope/invalidated notification on next watch/read.
    let _watch2 = ui
        .request(
            RequestId::Number(20),
            METHOD_VIEW_WATCH,
            json!({
                "query": { "kind": "badge", "workspaceId": "lw_canon" },
                "window": { "at": "tail", "rows": 1, "bytes": 4096 },
                "push": { "frames": 1, "bytes": 4096, "replace": true }
            }),
        )
        .await;
    fs::write(&identity, br#"{"userId":"local:other"}"#).expect("switch identity");
    ui.send(&JsonRpcRequest::new(
        RequestId::Number(21),
        METHOD_VIEW_READ,
        Some(json!({
            "query": { "kind": "badge", "workspaceId": "lw_canon" },
            "window": { "at": "tail", "rows": 1, "bytes": 4096 }
        })),
    ))
    .await;
    let mut saw_invalidated = false;
    let mut saw_err = false;
    while !(saw_invalidated && saw_err) {
        let msg = ui.recv_json().await;
        if msg["method"] == METHOD_SCOPE_INVALIDATED {
            assert_eq!(msg["params"]["scopeId"], attached.scope_id.0);
            saw_invalidated = true;
        } else if msg["id"] == 21 {
            assert_eq!(msg["error"]["code"], error_codes::UNAUTHORIZED);
            saw_err = true;
        } else if msg["method"] == METHOD_VIEW_CHANGED {
            continue;
        }
    }

    // Re-detach returns detached: false once already revoked/detached.
    let detach = ui
        .request(
            RequestId::Number(22),
            METHOD_WORKSPACE_DETACH,
            json!({ "scopeId": attached.scope_id.0 }),
        )
        .await;
    let detached: WorkspaceDetachResult =
        serde_json::from_value(detach["result"].clone()).expect("detach");
    assert!(detached.detached);

    let detach_again = ui
        .request(
            RequestId::Number(23),
            METHOD_WORKSPACE_DETACH,
            json!({ "scopeId": attached.scope_id.0 }),
        )
        .await;
    let detached2: WorkspaceDetachResult =
        serde_json::from_value(detach_again["result"].clone()).expect("detach again");
    assert!(!detached2.detached);

    ui.close().await;
    server.shutdown().await;
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}
