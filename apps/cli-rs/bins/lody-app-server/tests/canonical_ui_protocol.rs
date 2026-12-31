#![cfg(feature = "desktop-next")]
#![forbid(unsafe_code)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_app_protocol::next::{
    AttachCapabilities, AttachmentCancelResult, CallCancelResult, Error as NextError,
    SessionFactsResult, TurnOrderResult, TurnOrdering, WatchCloseResult, WorkspaceAttachResult,
    WorkspaceDetachResult,
};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonStartParams, InitializeParams, InitializeResult,
    InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
    METHOD_ATTACHMENT_CANCEL, METHOD_ATTACHMENT_STAGE, METHOD_CALL_CANCEL, METHOD_INITIALIZE,
    METHOD_INITIALIZED, METHOD_INPUT_SUBMIT, METHOD_SCOPE_INVALIDATED, METHOD_SESSION_SET_ARCHIVED,
    METHOD_TURN_STOP, METHOD_VIEW_ACK, METHOD_VIEW_CHANGED, METHOD_VIEW_READ, METHOD_VIEW_WATCH,
    METHOD_WATCH_CLOSE, METHOD_WORKSPACE_ATTACH, METHOD_WORKSPACE_DETACH, RequestId, WireFrame,
    WireFrameKind, WireFrameReassembler, error_codes, split_into_wire_chunks,
};
use lody_app_server::transport::start_uds_server;
use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_engine::LoroEngineHub;
use lody_env::{HostEnv, keys};
use lody_ports::{
    ClockPort, DataPlaneRoom, DataPlaneSyncPort as _, MachineIdentityPort, SequentialIdGenerator,
    VirtualClock, WorkspaceId,
};
use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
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
    notices: std::collections::VecDeque<Value>,
    seq: u32,
    ack: u32,
}

impl Pipe {
    async fn connect(path: &std::path::Path) -> Self {
        Self {
            stream: UnixStream::connect(path).await.expect("connect"),
            buf: Vec::with_capacity(8192),
            reassembler: WireFrameReassembler::new(),
            notices: std::collections::VecDeque::new(),
            seq: 0,
            ack: 0,
        }
    }

    async fn send<T: serde::Serialize>(&mut self, msg: &T) {
        let payload = serde_json::to_vec(msg).expect("encode json");
        self.seq += 1;
        let seq = self.seq;
        let chunks = split_into_wire_chunks(
            WireFrameKind::RpcJson,
            0,
            1,
            self.ack,
            None,
            &payload,
            || seq,
        )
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

    async fn next_notice(&mut self) -> Value {
        if let Some(msg) = self.notices.pop_front() {
            return msg;
        }
        self.recv_json().await
    }

    async fn request(&mut self, id: RequestId, method: &str, params: Value) -> Value {
        self.send(&JsonRpcRequest::new(id.clone(), method, Some(params)))
            .await;
        loop {
            let msg = self.recv_json().await;
            if msg.get("method").is_some() {
                self.notices.push_back(msg);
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
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    fs::create_dir_all(&dir).expect("create data dir");
    let machine_id = LocalMachineIdentityStore::new(MachineIdentityConfig {
        data_dir: dir.clone(),
        is_default_data_dir: false,
        namespace: env.platform.namespace().to_string(),
        user_identity: env.user_identity.clone(),
        state_anchor_dir: env.state_anchor_dir.clone(),
        platform: HostEnv::os_platform_tag(),
    })
    .with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>)
    .get_or_create_machine_id()
    .expect("machine id");
    {
        let ws = WorkspaceId("lw_canon".to_owned());
        let hub = LoroEngineHub::open_dir(&dir, machine_id.clone()).expect("open hub");
        let machine_key = format!("machine-{}", machine_id.0);
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["m", &machine_key, "ownerUserId"], &json!("local:owner"))],
        )
        .expect("seed machine owner");
        hub.create_loro_session_meta(
            &ws,
            "s-stage",
            &std::collections::BTreeMap::from([
                ("id".to_owned(), json!("s-stage")),
                ("machineId".to_owned(), json!(machine_id.0)),
                ("userId".to_owned(), json!("local:owner")),
                ("historyBackend".to_owned(), json!("roost")),
                ("cliType".to_owned(), json!("builtin")),
                ("agentType".to_owned(), json!("claude")),
                ("agentConfigId".to_owned(), json!("unconfigured-fixture")),
                ("status".to_owned(), json!({"type":"idle"})),
                ("title".to_owned(), json!("Stage attachment session")),
                ("titleSource".to_owned(), json!("user")),
            ]),
        )
        .expect("seed roost session");
        hub.suspend_storage().await.expect("suspend seed hub");
    }

    let mut cfg =
        AppServerAssemblyConfig::new(dir.clone(), "host-canonical".to_owned(), None, clock, ids);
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
            Some(
                error_codes::UNAUTHORIZED
                    | error_codes::FORBIDDEN
                    | error_codes::NOT_FOUND
                    | error_codes::CONFLICT
                    | error_codes::UNAVAILABLE
            )
        ),
        "{bad_attach}"
    );
    assert_eq!(bad_attach["error"]["data"]["retryable"], false);

    // Unattached canonical calls to attachment/stage and attachment/cancel fail with UNAUTHORIZED.
    let unattached_stage = ui
        .request(
            RequestId::Number(101),
            METHOD_ATTACHMENT_STAGE,
            json!({ "workspaceId": "lw_canon", "sessionId": "s-stage", "op": "list" }),
        )
        .await;
    assert_eq!(unattached_stage["error"]["code"], error_codes::UNAUTHORIZED);

    let unattached_cancel = ui
        .request(
            RequestId::Number(102),
            METHOD_ATTACHMENT_CANCEL,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "inputId": "00000000-0000-0000-0000-000000000042"
            }),
        )
        .await;
    assert_eq!(
        unattached_cancel["error"]["code"],
        error_codes::UNAUTHORIZED
    );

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
        .request(
            RequestId::Number(12),
            METHOD_CALL_CANCEL,
            json!({ "id": 0 }),
        )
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

    let stage_input_id = "00000000-0000-0000-0000-000000000042";
    assert_eq!(attached.machine_id, machine_id);

    // Foreign workspaceId on attachment/stage and attachment/cancel returns real UNAUTHORIZED.
    let foreign_stage = ui
        .request(
            RequestId::Number(110),
            METHOD_ATTACHMENT_STAGE,
            json!({ "workspaceId": "lw_other", "sessionId": "s-stage", "op": "list" }),
        )
        .await;
    assert!(foreign_stage.get("result").is_none(), "{foreign_stage}");
    assert_eq!(foreign_stage["error"]["code"], error_codes::UNAUTHORIZED);
    assert_eq!(foreign_stage["error"]["data"]["retryable"], false);

    let foreign_cancel = ui
        .request(
            RequestId::Number(111),
            METHOD_ATTACHMENT_CANCEL,
            json!({
                "workspaceId": "lw_other",
                "sessionId": "s-stage",
                "inputId": stage_input_id
            }),
        )
        .await;
    assert!(foreign_cancel.get("result").is_none(), "{foreign_cancel}");
    assert_eq!(foreign_cancel["error"]["code"], error_codes::UNAUTHORIZED);
    assert_eq!(foreign_cancel["error"]["data"]["retryable"], false);

    // Invalid op ("cancel") or smuggled "action" on attachment/stage returns INVALID_PARAMS.
    let bad_op = ui
        .request(
            RequestId::Number(112),
            METHOD_ATTACHMENT_STAGE,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "op": "cancel",
                "inputId": stage_input_id
            }),
        )
        .await;
    assert_eq!(bad_op["error"]["code"], error_codes::INVALID_PARAMS);

    let smuggled_action = ui
        .request(
            RequestId::Number(113),
            METHOD_ATTACHMENT_STAGE,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "op": "list",
                "action": "cancel"
            }),
        )
        .await;
    assert_eq!(
        smuggled_action["error"]["code"],
        error_codes::INVALID_PARAMS
    );

    // Unknown field or blank string on attachment/cancel returns INVALID_PARAMS.
    let bad_cancel_field = ui
        .request(
            RequestId::Number(114),
            METHOD_ATTACHMENT_CANCEL,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "inputId": stage_input_id,
                "extra": true
            }),
        )
        .await;
    assert_eq!(
        bad_cancel_field["error"]["code"],
        error_codes::INVALID_PARAMS
    );

    let blank_cancel = ui
        .request(
            RequestId::Number(115),
            METHOD_ATTACHMENT_CANCEL,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "   ",
                "inputId": stage_input_id
            }),
        )
        .await;
    assert_eq!(blank_cancel["error"]["code"], error_codes::INVALID_PARAMS);

    // attachment/stage begin + chunk with mode: "steer" succeeds directly in JSON-RPC result.
    let stage_begin = ui
        .request(
            RequestId::Number(116),
            METHOD_ATTACHMENT_STAGE,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "op": "begin",
                "inputId": stage_input_id,
                "text": "steer with file",
                "mode": "steer",
                "expectedTurnId": "turn-live-1",
                "attachments": [{
                    "kind": "file",
                    "fileName": "note.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 5
                }]
            }),
        )
        .await;
    assert!(stage_begin.get("error").is_none(), "{stage_begin}");
    assert_eq!(stage_begin["result"]["received"], json!([0]));
    assert_eq!(stage_begin["result"]["verified"], json!([0]));
    assert_eq!(stage_begin["result"]["ready"], false);
    assert_eq!(stage_begin["result"]["submitted"], false);

    let stage_chunk = ui
        .request(
            RequestId::Number(117),
            METHOD_ATTACHMENT_STAGE,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "op": "chunk",
                "inputId": stage_input_id,
                "index": 0,
                "offset": 0,
                "base64": STANDARD.encode(b"hello")
            }),
        )
        .await;
    assert!(stage_chunk.get("error").is_none(), "{stage_chunk}");
    assert_eq!(stage_chunk["result"]["received"], json!([5]));
    assert_eq!(stage_chunk["result"]["verified"], json!([5]));
    assert_eq!(stage_chunk["result"]["ready"], true);
    assert_eq!(stage_chunk["result"]["submitted"], false);

    let stage_original = ui
        .request(
            RequestId::Number(118),
            METHOD_ATTACHMENT_STAGE,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "op": "original",
                "inputId": stage_input_id
            }),
        )
        .await;
    assert!(stage_original.get("error").is_none(), "{stage_original}");
    assert_eq!(stage_original["result"]["mode"], "steer");
    assert_eq!(stage_original["result"]["expectedTurnId"], "turn-live-1");

    let stage_list = ui
        .request(
            RequestId::Number(119),
            METHOD_ATTACHMENT_STAGE,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "op": "list"
            }),
        )
        .await;
    assert!(stage_list.get("error").is_none(), "{stage_list}");
    assert_eq!(stage_list["result"]["items"][0]["inputId"], stage_input_id);

    // First attachment/cancel returns { canceled: true }; second returns { canceled: false }.
    let cancel1 = ui
        .request(
            RequestId::Number(120),
            METHOD_ATTACHMENT_CANCEL,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "inputId": stage_input_id
            }),
        )
        .await;
    assert!(cancel1.get("error").is_none(), "{cancel1}");
    let cancel1_res: AttachmentCancelResult =
        serde_json::from_value(cancel1["result"].clone()).expect("cancel1 result");
    assert!(cancel1_res.canceled);

    let cancel2 = ui
        .request(
            RequestId::Number(121),
            METHOD_ATTACHMENT_CANCEL,
            json!({
                "workspaceId": "lw_canon",
                "sessionId": "s-stage",
                "inputId": stage_input_id
            }),
        )
        .await;
    assert!(cancel2.get("error").is_none(), "{cancel2}");
    let cancel2_res: AttachmentCancelResult =
        serde_json::from_value(cancel2["result"].clone()).expect("cancel2 result");
    assert!(!cancel2_res.canceled);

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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn canonical_navigation_pages_locate_live_watch_and_stale_layout() {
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
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ids = Arc::new(SequentialIdGenerator::new(1));
    fs::create_dir_all(&dir).expect("create data dir");
    let machine_id = LocalMachineIdentityStore::new(MachineIdentityConfig {
        data_dir: dir.clone(),
        is_default_data_dir: false,
        namespace: env.platform.namespace().to_string(),
        user_identity: env.user_identity.clone(),
        state_anchor_dir: env.state_anchor_dir.clone(),
        platform: HostEnv::os_platform_tag(),
    })
    .with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>)
    .get_or_create_machine_id()
    .expect("machine id");

    let ws = WorkspaceId("lw_nav".to_owned());
    let base_ts = 1_759_999_000_000u64;
    let total_bulk = 2_000usize;
    {
        let hub = LoroEngineHub::open_dir(&dir, machine_id.clone()).expect("open hub");
        let machine_key = format!("machine-{}", machine_id.0);
        let mut owned_paths: Vec<(String, String, Value)> = Vec::with_capacity(total_bulk * 7 + 40);
        owned_paths.push(("m".into(), machine_key, json!({})));
        let mut push_session = |sid: &str, title: &str, ts: u64, extra: &[(&str, Value)]| {
            let doc = format!("session-{sid}");
            owned_paths.push(("e".into(), doc.clone(), json!(true)));
            owned_paths.push(("m".into(), format!("{doc}\0machineId"), json!(machine_id.0)));
            owned_paths.push(("m".into(), format!("{doc}\0userId"), json!("local:owner")));
            owned_paths.push(("m".into(), format!("{doc}\0historyBackend"), json!("roost")));
            owned_paths.push(("m".into(), format!("{doc}\0title"), json!(title)));
            owned_paths.push(("m".into(), format!("{doc}\0status"), json!({"type":"idle"})));
            owned_paths.push(("m".into(), format!("{doc}\0lastMessageAt"), json!(ts)));
            for (k, v) in extra {
                owned_paths.push(("m".into(), format!("{doc}\0{k}"), v.clone()));
            }
        };
        push_session(
            "s-pin",
            "Pinned root",
            base_ts + 9_000,
            &[("isPinned", json!(true))],
        );
        push_session(
            "s-parent",
            "Parent root",
            base_ts + 8_000,
            &[("orderKey", json!("a0"))],
        );
        push_session(
            "s-child",
            "Child session",
            base_ts + 8_500,
            &[("openedBySessionId", json!("s-parent"))],
        );
        push_session(
            "s-settled",
            "Settled root",
            base_ts + 100,
            &[("settledAt", json!(base_ts + 200))],
        );
        for i in 0..total_bulk {
            let sid = format!("bulk-{i:04}");
            let title = format!("Bulk {i:04}");
            push_session(&sid, &title, base_ts + (i as u64), &[]);
        }

        // Write in bounded chunks using flock_put_batch with exact Meta keys.
        let mut ops: Vec<Vec<String>> = Vec::with_capacity(owned_paths.len());
        for (ns, key, _) in &owned_paths {
            let mut segs = vec![ns.clone()];
            for part in key.split('\0') {
                segs.push(part.to_owned());
            }
            ops.push(segs);
        }
        // First entry was machine ownerUserId; rewrite it cleanly.
        let mut batch: Vec<(&[&str], &Value)> = Vec::new();
        let owner_val = json!("local:owner");
        let machine_doc = format!("machine-{}", machine_id.0);
        let owner_key = ["m", machine_doc.as_str(), "ownerUserId"];
        batch.push((&owner_key, &owner_val));
        hub.flock_put_batch(&ws, &DataPlaneRoom::Meta, &batch)
            .expect("seed machine owner");

        let seg_refs: Vec<Vec<&str>> = ops
            .iter()
            .skip(1)
            .map(|segs| segs.iter().map(String::as_str).collect())
            .collect();
        for chunk in (0..seg_refs.len()).step_by(500) {
            let end = (chunk + 500).min(seg_refs.len());
            let pairs: Vec<(&[&str], &Value)> = (chunk..end)
                .map(|idx| (seg_refs[idx].as_slice(), &owned_paths[idx + 1].2))
                .collect();
            hub.flock_put_batch(&ws, &DataPlaneRoom::Meta, &pairs)
                .expect("seed bulk meta batch");
        }
        hub.suspend_storage().await.expect("suspend seed hub");
    }

    let mut cfg =
        AppServerAssemblyConfig::new(dir.clone(), "host-nav".to_owned(), None, clock, ids);
    cfg.desktop_host_managed = true;
    cfg.daemon_config.desktop_host_managed = true;
    cfg.daemon_config.host_env = Some(env);
    cfg.daemon_config.enable_local_ipc = false;
    let state = Box::pin(build_assembled_server_state(cfg))
        .await
        .expect("assemble");
    fs::write(
        dir.join("local-identity.json"),
        br#"{"userId":"local:owner"}"#,
    )
    .expect("identity");
    fs::write(
        dir.join("workspace-catalog.json"),
        br#"{"workspaces":[{"workspaceId":"lw_nav","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("catalog");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start daemon");

    let socket = tmp.path().join("nav.sock");
    let server = start_uds_server(&socket, Arc::clone(&state)).expect("uds server");
    let (token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Pipe::connect(&socket).await;
    handshake(&mut ui, &token).await;

    let attach = ui
        .request(
            RequestId::Number(1),
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": "lw_nav" }),
        )
        .await;
    assert!(attach.get("error").is_none(), "{attach}");

    let list = json!({
        "kind": "active",
        "scope": "mine",
        "groupBy": "status",
        "zone": "UTC"
    });

    // Watch groups (initial snapshot carries layout_revision in page.revision).
    let watch_groups = ui
        .request(
            RequestId::Number(10),
            METHOD_VIEW_WATCH,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "groups" }
                },
                "window": { "at": "head", "rows": 20, "bytes": 32768 },
                "push": { "frames": 2, "bytes": 32768, "replace": true }
            }),
        )
        .await;
    assert!(watch_groups.get("error").is_none(), "{watch_groups}");
    let layout_rev = watch_groups["result"]["page"]["revision"]
        .as_u64()
        .expect("layout revision");
    assert!(layout_rev >= 1, "{watch_groups}");
    let group_keys: Vec<&str> = watch_groups["result"]["page"]["items"]
        .as_array()
        .expect("group items")
        .iter()
        .map(|it| it["id"].as_str().expect("group id"))
        .collect();
    assert_eq!(group_keys, vec!["pinned", "focus", "later", "settled"]);
    assert_eq!(
        watch_groups["result"]["page"]["items"][0]["detail"]["kind"],
        "navGroup"
    );
    assert_eq!(
        watch_groups["result"]["page"]["items"][0]["detail"]["group"]["kind"],
        "pinned"
    );
    assert_eq!(
        watch_groups["result"]["page"]["items"][1]["detail"]["group"]["count"],
        (total_bulk + 2) as u64
    );

    // Bounded forward pagination over 2,001 focus roots with Head -> After -> Before.
    let head_roots = ui
        .request(
            RequestId::Number(20),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "roots", "group": "focus", "layout": layout_rev }
                },
                "window": { "at": "head", "rows": 50, "bytes": 65536 }
            }),
        )
        .await;
    assert!(head_roots.get("error").is_none(), "{head_roots}");
    assert!(head_roots["result"]["page"]["before"].is_null());
    let after_tok = head_roots["result"]["page"]["after"]
        .as_str()
        .expect("after cursor")
        .to_owned();
    let head_ids: Vec<&str> = head_roots["result"]["page"]["items"]
        .as_array()
        .expect("head items")
        .iter()
        .map(|it| it["id"].as_str().expect("root id"))
        .collect();
    assert!(!head_ids.is_empty());
    assert!(head_ids.len() <= 50);
    assert_eq!(head_ids[0], "s-parent");
    assert_eq!(
        head_roots["result"]["page"]["items"][0]["detail"]["kind"],
        "navSession"
    );
    assert_eq!(
        head_roots["result"]["page"]["items"][0]["detail"]["session"]["hasChildren"],
        true
    );

    let next_roots = ui
        .request(
            RequestId::Number(21),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "roots", "group": "focus", "layout": layout_rev }
                },
                "window": { "at": { "after": after_tok }, "rows": 50, "bytes": 65536 }
            }),
        )
        .await;
    assert!(next_roots.get("error").is_none(), "{next_roots}");
    let next_ids: Vec<&str> = next_roots["result"]["page"]["items"]
        .as_array()
        .expect("next items")
        .iter()
        .map(|it| it["id"].as_str().expect("root id"))
        .collect();
    assert!(!next_ids.is_empty());
    assert!(next_ids.iter().all(|id| !head_ids.contains(id)));
    let before_tok = next_roots["result"]["page"]["before"]
        .as_str()
        .expect("before cursor")
        .to_owned();

    let back_roots = ui
        .request(
            RequestId::Number(22),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "roots", "group": "focus", "layout": layout_rev }
                },
                "window": { "at": { "before": before_tok }, "rows": 50, "bytes": 65536 }
            }),
        )
        .await;
    assert!(back_roots.get("error").is_none(), "{back_roots}");
    let back_ids: Vec<&str> = back_roots["result"]["page"]["items"]
        .as_array()
        .expect("back items")
        .iter()
        .map(|it| it["id"].as_str().expect("root id"))
        .collect();
    assert_eq!(back_ids[back_ids.len() - 1], head_ids[head_ids.len() - 1]);

    // Tail read returns the final visual page (after == null, before != null, non-reversed order).
    let tail_roots = ui
        .request(
            RequestId::Number(23),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "roots", "group": "focus", "layout": layout_rev }
                },
                "window": { "at": "tail", "rows": 10, "bytes": 65536 }
            }),
        )
        .await;
    assert!(tail_roots.get("error").is_none(), "{tail_roots}");
    assert!(tail_roots["result"]["page"]["after"].is_null());
    assert!(tail_roots["result"]["page"]["before"].is_string());
    let tail_ids: Vec<&str> = tail_roots["result"]["page"]["items"]
        .as_array()
        .expect("tail items")
        .iter()
        .map(|it| it["id"].as_str().expect("root id"))
        .collect();
    assert_eq!(tail_ids.len(), 10);
    // Ascending IDs follow manual orderKey `"a0"`, so tail is `bulk-1990..=bulk-1999`.
    assert_eq!(tail_ids[0], "bulk-1990");
    assert_eq!(tail_ids[tail_ids.len() - 1], "bulk-1999");

    // Children page under s-parent.
    let children = ui
        .request(
            RequestId::Number(24),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "children", "parent": "s-parent", "layout": layout_rev }
                },
                "window": { "at": "head", "rows": 10, "bytes": 16384 }
            }),
        )
        .await;
    assert!(children.get("error").is_none(), "{children}");
    assert_eq!(
        children["result"]["page"]["items"]
            .as_array()
            .expect("children")
            .len(),
        1
    );
    assert_eq!(children["result"]["page"]["items"][0]["id"], "s-child");

    // Locate returns groupKey, parentId, and layoutRevision for nested child and bulk session.
    let locate_child = ui
        .request(
            RequestId::Number(25),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "locate", "sessionId": "s-child", "layout": layout_rev }
                },
                "window": { "at": "tail", "rows": 1, "bytes": 16384 }
            }),
        )
        .await;
    assert!(locate_child.get("error").is_none(), "{locate_child}");
    assert_eq!(
        locate_child["result"]["page"]["items"][0]["detail"],
        json!({
            "kind": "navLocate",
            "locate": {
                "sessionId": "s-child",
                "groupKey": "focus",
                "parentId": "s-parent",
                "layoutRevision": layout_rev
            }
        })
    );

    let locate_bulk = ui
        .request(
            RequestId::Number(26),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "locate", "sessionId": "bulk-1500", "layout": layout_rev }
                },
                "window": { "at": "tail", "rows": 1, "bytes": 16384 }
            }),
        )
        .await;
    assert!(locate_bulk.get("error").is_none(), "{locate_bulk}");
    assert_eq!(
        locate_bulk["result"]["page"]["items"][0]["detail"]["locate"]["groupKey"],
        "focus"
    );

    let locate_missing = ui
        .request(
            RequestId::Number(27),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "locate", "sessionId": "does-not-exist" }
                },
                "window": { "at": "tail", "rows": 1, "bytes": 16384 }
            }),
        )
        .await;
    assert!(locate_missing.get("error").is_none(), "{locate_missing}");
    assert!(
        locate_missing["result"]["page"]["items"]
            .as_array()
            .expect("empty")
            .is_empty()
    );

    // Live structural Meta update via canonical session/setArchived (archive -> restore) bumps
    // layout_revision monotonically even across A -> B -> A and pushes view/changed.
    let archive_req = serde_json::to_value(
        lody_app_protocol::workspace_commands::SessionSetArchivedParams {
            workspace_id: WorkspaceId("lw_nav".to_owned()),
            session_id: lody_ports::SessionId("bulk-0000".to_owned()),
            archived: true,
            expected_revision: None,
        },
    )
    .expect("archive params");
    let archive_resp = ui
        .request(
            RequestId::Number(28),
            METHOD_SESSION_SET_ARCHIVED,
            archive_req,
        )
        .await;
    assert!(archive_resp.get("error").is_none(), "{archive_resp}");
    assert_eq!(archive_resp["result"]["archived"], true, "{archive_resp}");

    let new_rev = loop {
        let msg = ui.next_notice().await;
        if msg["method"] == METHOD_VIEW_CHANGED && msg["params"]["watchId"] == 10 {
            let rev = msg["params"]["revision"]
                .as_u64()
                .or_else(|| msg["params"]["page"]["revision"].as_u64())
                .unwrap_or_else(|| panic!("changed revision missing: {msg}"));
            assert!(rev > layout_rev, "{msg}");
            break rev;
        }
    };

    // Stale layout on roots, children, and locate fails with Error::Stale.
    for (req_id, part) in [
        (
            30,
            json!({ "kind": "roots", "group": "focus", "layout": layout_rev }),
        ),
        (
            31,
            json!({ "kind": "children", "parent": "s-parent", "layout": layout_rev }),
        ),
        (
            32,
            json!({ "kind": "locate", "sessionId": "s-child", "layout": layout_rev }),
        ),
    ] {
        let stale = ui
            .request(
                RequestId::Number(req_id),
                METHOD_VIEW_READ,
                json!({
                    "query": {
                        "kind": "navigation",
                        "workspaceId": "lw_nav",
                        "list": list,
                        "part": part
                    },
                    "window": {
                        "at": if req_id == 32 { "tail" } else { "head" },
                        "rows": if req_id == 32 { 1 } else { 10 },
                        "bytes": 16384
                    }
                }),
            )
            .await;
        assert_eq!(
            stale["error"]["code"],
            NextError::Stale.to_jsonrpc_code(),
            "{stale}"
        );
    }

    // Fresh layout_rev succeeds and bulk-0000 is no longer in the active list.
    let located_archived = ui
        .request(
            RequestId::Number(33),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "locate", "sessionId": "bulk-0000", "layout": new_rev }
                },
                "window": { "at": "tail", "rows": 1, "bytes": 16384 }
            }),
        )
        .await;
    assert!(
        located_archived.get("error").is_none(),
        "{located_archived}"
    );
    assert!(
        located_archived["result"]["page"]["items"]
            .as_array()
            .expect("items")
            .is_empty()
    );

    // Restore bulk-0000 (A -> B -> A): layout_revision must strictly advance past new_rev.
    ui.send(&JsonRpcNotification::new(
        METHOD_VIEW_ACK,
        Some(json!({ "watchId": 10, "seenSeq": 1, "revision": new_rev })),
    ))
    .await;
    let restore_req = serde_json::to_value(
        lody_app_protocol::workspace_commands::SessionSetArchivedParams {
            workspace_id: WorkspaceId("lw_nav".to_owned()),
            session_id: lody_ports::SessionId("bulk-0000".to_owned()),
            archived: false,
            expected_revision: None,
        },
    )
    .expect("restore params");
    let restore_resp = ui
        .request(
            RequestId::Number(34),
            METHOD_SESSION_SET_ARCHIVED,
            restore_req,
        )
        .await;
    assert!(restore_resp.get("error").is_none(), "{restore_resp}");
    assert_eq!(restore_resp["result"]["archived"], false, "{restore_resp}");
    let rev3 = loop {
        let msg = ui.next_notice().await;
        if msg["method"] == METHOD_VIEW_CHANGED && msg["params"]["watchId"] == 10 {
            let rev = msg["params"]["revision"]
                .as_u64()
                .or_else(|| msg["params"]["page"]["revision"].as_u64())
                .unwrap_or_else(|| panic!("restored revision missing: {msg}"));
            assert!(rev > new_rev, "{msg}");
            break rev;
        }
    };
    let located_restored = ui
        .request(
            RequestId::Number(35),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "navigation",
                    "workspaceId": "lw_nav",
                    "list": list,
                    "part": { "kind": "locate", "sessionId": "bulk-0000", "layout": rev3 }
                },
                "window": { "at": "tail", "rows": 1, "bytes": 16384 }
            }),
        )
        .await;
    assert!(
        located_restored.get("error").is_none(),
        "{located_restored}"
    );
    assert_eq!(
        located_restored["result"]["page"]["items"][0]["detail"]["locate"]["layoutRevision"],
        rev3
    );

    ui.close().await;
    server.shutdown().await;
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn default_data_dir_rejects_workspace_attach_with_explicit_and_omitted_workspace_id() {
    for explicit_env_path in [false, true] {
        let tmp = tempfile::tempdir().expect("tmp");
        let default_dir = tmp
            .path()
            .join(lody_env::InstallationPlatform::Local.data_directory_name());
        fs::create_dir_all(&default_dir).expect("create default data dir");
        let env = HostEnv::from_lookup(|key| match key {
            keys::HOME => Some(tmp.path().to_string_lossy().into_owned()),
            keys::LODY_DATA_DIR if explicit_env_path => {
                Some(default_dir.to_string_lossy().into_owned())
            }
            keys::LODY_PLATFORM => Some("local".to_owned()),
            keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
            keys::USER => Some("tester".to_owned()),
            _ => None,
        })
        .expect("env");
        assert_eq!(env.data_dir, default_dir);

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids = Arc::new(SequentialIdGenerator::new(1));
        let machine_id = LocalMachineIdentityStore::new(MachineIdentityConfig {
            data_dir: default_dir.clone(),
            is_default_data_dir: !explicit_env_path,
            namespace: env.platform.namespace().to_string(),
            user_identity: env.user_identity.clone(),
            state_anchor_dir: env.state_anchor_dir.clone(),
            platform: HostEnv::os_platform_tag(),
        })
        .with_clock(Arc::clone(&clock) as Arc<dyn ClockPort>)
        .get_or_create_machine_id()
        .expect("machine id");
        {
            let ws = WorkspaceId("lw_default".to_owned());
            let hub = LoroEngineHub::open_dir(&default_dir, machine_id.clone()).expect("open hub");
            let machine_key = format!("machine-{}", machine_id.0);
            hub.flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(&["m", &machine_key, "ownerUserId"], &json!("local:owner"))],
            )
            .expect("seed machine owner");
            hub.suspend_storage().await.expect("suspend seed hub");
        }

        let mut cfg = AppServerAssemblyConfig::new(
            default_dir.clone(),
            "host-default-dir-gate".to_owned(),
            None,
            clock,
            ids,
        );
        cfg.desktop_host_managed = true;
        cfg.daemon_config.desktop_host_managed = true;
        cfg.daemon_config.host_env = Some(env);
        cfg.daemon_config.enable_local_ipc = false;
        let state = Box::pin(build_assembled_server_state(cfg))
            .await
            .expect("assemble");
        fs::write(
            default_dir.join("local-identity.json"),
            br#"{"userId":"local:owner"}"#,
        )
        .expect("write identity");
        fs::write(
            default_dir.join("workspace-catalog.json"),
            br#"{"workspaces":[{"workspaceId":"lw_default","role":"owner","state":"active","slug":"local"}]}"#,
        )
        .expect("write catalog");
        state
            .ports
            .host_control
            .start_daemon(DaemonStartParams::default(), 1)
            .await
            .expect("start daemon");

        let socket = tmp.path().join("default-gate.sock");
        let server = start_uds_server(&socket, Arc::clone(&state)).expect("uds server");
        let (token, _) = state.tokens.mint_ui_token(
            state.ports.ids.as_ref(),
            state.ports.clock.as_ref(),
            None,
            None,
        );
        let mut ui = Pipe::connect(&socket).await;
        handshake(&mut ui, &token).await;

        let omitted = ui
            .request(RequestId::Number(10), METHOD_WORKSPACE_ATTACH, json!({}))
            .await;
        assert!(omitted.get("result").is_none(), "{omitted}");
        assert_eq!(omitted["error"]["code"], error_codes::UNAUTHORIZED);
        assert_eq!(omitted["error"]["data"]["code"], "unauthorized");

        let explicit = ui
            .request(
                RequestId::Number(11),
                METHOD_WORKSPACE_ATTACH,
                json!({ "workspaceId": "lw_default" }),
            )
            .await;
        assert!(explicit.get("result").is_none(), "{explicit}");
        assert_eq!(explicit["error"]["code"], error_codes::UNAUTHORIZED);
        assert_eq!(explicit["error"]["data"]["code"], "unauthorized");

        let read_after_reject = ui
            .request(
                RequestId::Number(12),
                METHOD_VIEW_READ,
                json!({
                    "query": { "kind": "badge", "workspaceId": "lw_default" },
                    "window": { "at": "tail", "rows": 1, "bytes": 4096 }
                }),
            )
            .await;
        assert!(
            read_after_reject.get("result").is_none(),
            "{read_after_reject}"
        );
        assert_eq!(
            read_after_reject["error"]["data"]["code"], "closed",
            "{read_after_reject}"
        );

        ui.close().await;
        server.shutdown().await;
        state.agent_subsystem.shutdown().await;
        state.shutdown_storage().await;
    }
}
