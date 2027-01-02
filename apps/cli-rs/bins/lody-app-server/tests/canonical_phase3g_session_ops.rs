#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![cfg(feature = "desktop-next")]
#![forbid(unsafe_code)]

use lody_app_protocol::session_commands::{
    SessionAcknowledgeFailureResult, SessionGoalAction, SessionGoalResult, SessionMarkReadResult,
    SessionMarkUnreadResult, SessionSetStatusResult, SessionSetTabClosedResult,
    SessionUpsertTurnResult,
};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonStartParams, InitializeParams, InitializeResult,
    InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
    METHOD_HOST_AUTH_TOKEN, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_PROPOSAL_DECIDE,
    METHOD_SESSION_ACKNOWLEDGE_FAILURE, METHOD_SESSION_EDIT_AND_RESEND, METHOD_SESSION_FORK,
    METHOD_SESSION_GOAL, METHOD_SESSION_MARK_READ, METHOD_SESSION_MARK_UNREAD,
    METHOD_SESSION_RETRY_SYNC, METHOD_SESSION_SET_COLLABORATION_STOPPED, METHOD_SESSION_SET_PARENT,
    METHOD_SESSION_SET_STATUS, METHOD_SESSION_SET_TAB_CLOSED, METHOD_SESSION_SUGGEST_TITLE,
    METHOD_SESSION_TERMINATE, METHOD_SESSION_UNDO_STATUS, METHOD_SESSION_UPSERT_TURN,
    METHOD_VIEW_READ, METHOD_WORKSPACE_ATTACH, RequestId, WireFrame, WireFrameKind,
    WireFrameReassembler, authorize_role_method, error_codes, is_canonical_ui_control_method,
    is_canonical_ui_method, split_into_wire_chunks,
};
use lody_app_server::transport::start_uds_server;
use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_engine::LoroEngineHub;
use lody_env::{HostEnv, keys};
use lody_ports::{
    ClockPort, DataPlaneRoom, DataPlaneSyncPort, MachineIdentityPort, SequentialIdGenerator,
    VirtualClock, WorkspaceId,
};
use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const FORK_UUID: &str = "11111111-2222-4333-8444-555555555555";
const VALID_HEX64: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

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

    async fn request(&mut self, id: u32, method: &str, params: Value) -> Value {
        let req_id = RequestId::Number(i64::from(id));
        self.send(&JsonRpcRequest::new(req_id, method, Some(params)))
            .await;
        loop {
            let msg = self.recv_json().await;
            if msg.get("method").is_some() {
                continue;
            }
            assert_eq!(msg["id"], i64::from(id));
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
            1,
            METHOD_INITIALIZE,
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role: ClientRole::UiClient,
                token: token.to_owned(),
                client_instance_id: "canon-p3g-session-test".to_owned(),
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

fn assert_rpc_ok(resp: &Value, label: &str) -> Value {
    assert!(
        resp.get("error").is_none(),
        "{label}: unexpected error {resp}"
    );
    resp.get("result")
        .cloned()
        .unwrap_or_else(|| panic!("{label}: missing result in {resp}"))
}

fn assert_rpc_err(resp: &Value, expected_code: i64, expected_wire: &str, label: &str) {
    let err = resp
        .get("error")
        .unwrap_or_else(|| panic!("{label}: expected error, got {resp}"));
    assert_eq!(err["code"], expected_code, "{label}: {resp}");
    assert_eq!(err["data"]["code"], expected_wire, "{label}: {resp}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn phase3g_all_15_session_and_proposal_methods_over_uds() {
    let all_15 = [
        METHOD_SESSION_RETRY_SYNC,
        METHOD_SESSION_EDIT_AND_RESEND,
        METHOD_SESSION_FORK,
        METHOD_SESSION_GOAL,
        METHOD_PROPOSAL_DECIDE,
        METHOD_SESSION_MARK_READ,
        METHOD_SESSION_MARK_UNREAD,
        METHOD_SESSION_ACKNOWLEDGE_FAILURE,
        METHOD_SESSION_SUGGEST_TITLE,
        METHOD_SESSION_SET_TAB_CLOSED,
        METHOD_SESSION_SET_COLLABORATION_STOPPED,
        METHOD_SESSION_SET_PARENT,
        METHOD_SESSION_SET_STATUS,
        METHOD_SESSION_UNDO_STATUS,
        METHOD_SESSION_TERMINATE,
        METHOD_SESSION_UPSERT_TURN,
    ];
    for method in all_15 {
        assert!(is_canonical_ui_method(method), "{method}");
        assert!(authorize_role_method(ClientRole::UiClient, method).is_ok());
        assert!(authorize_role_method(ClientRole::DesktopHost, method).is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, method).is_err());
        assert_eq!(
            is_canonical_ui_control_method(method),
            method == METHOD_SESSION_TERMINATE,
            "{method}"
        );
    }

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

    let ws = WorkspaceId("lw_p3g".to_owned());
    let root_a = "root-a";
    let root_b = "root-b";
    let tab_a = "tab-a";

    {
        let hub = LoroEngineHub::open_dir(&dir, machine_id.clone()).expect("open hub");
        let machine_key = format!("machine-{}", machine_id.0);
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["m", &machine_key, "ownerUserId"], &json!("local:owner"))],
        )
        .expect("seed machine owner");
        for (sid, extra) in [
            (
                root_a,
                vec![
                    ("lastMessageAt", json!(2_000u64)),
                    ("lastReadAt", json!(500u64)),
                    ("lastFailedUserMsgId", json!("err-1")),
                    ("lastHandledUserMsgId", json!("err-1")),
                ],
            ),
            (root_b, vec![("lastMessageAt", json!(3_000u64))]),
            (
                tab_a,
                vec![
                    ("parentSessionId", json!(root_a)),
                    ("isTabClosed", json!(false)),
                ],
            ),
        ] {
            let mut fields = BTreeMap::from([
                ("id".to_owned(), json!(sid)),
                ("machineId".to_owned(), json!(machine_id.0)),
                ("userId".to_owned(), json!("local:owner")),
                ("historyBackend".to_owned(), json!("roost")),
                ("cliType".to_owned(), json!("builtin")),
                ("agentType".to_owned(), json!("codex")),
                ("agentConfigId".to_owned(), json!("ag-1")),
                ("status".to_owned(), json!({ "type": "idle" })),
                ("title".to_owned(), json!(format!("Title {sid}"))),
                ("titleSource".to_owned(), json!("user")),
            ]);
            for (k, v) in extra {
                fields.insert(k.to_owned(), v);
            }
            hub.create_loro_session_meta(&ws, sid, &fields)
                .expect("seed session");
        }
        hub.suspend_storage().await.expect("suspend seed hub");
    }

    let mut cfg =
        AppServerAssemblyConfig::new(dir.clone(), "host-p3g".to_owned(), None, clock.clone(), ids);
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
        br#"{"workspaces":[{"workspaceId":"lw_p3g","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("catalog");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start daemon");

    let socket = tmp.path().join("p3g.sock");
    let server = start_uds_server(&socket, Arc::clone(&state)).expect("uds server");
    let (token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Pipe::connect(&socket).await;
    handshake(&mut ui, &token).await;

    let mut next_id = 10u32;
    let mut req_id = || {
        let id = next_id;
        next_id += 1;
        id
    };

    let attach = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": ws.0 }),
        )
        .await;
    assert!(attach.get("error").is_none(), "attach failed: {attach}");

    // 1. Strict -32602 validation / unknown-field / missing-explicit-null checks.
    for (method, bad_params) in [
        (
            METHOD_SESSION_RETRY_SYNC,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "extra": 1 }),
        ),
        (
            METHOD_SESSION_EDIT_AND_RESEND,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "expectedUserTurnId": "u1",
                "replacementUserTurnId": "u1",
                "prompt": "edited"
            }),
        ),
        (
            METHOD_SESSION_FORK,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "sourceTurnId": "t1",
                "targetSessionId": "not-a-uuid"
            }),
        ),
        (
            METHOD_SESSION_GOAL,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "action": "set"
            }),
        ),
        (
            METHOD_PROPOSAL_DECIDE,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "turnId": "t1",
                "itemId": "i1",
                "proposalId": "p1",
                "expectedFingerprint": "bad",
                "decision": "accept"
            }),
        ),
        (
            METHOD_SESSION_MARK_READ,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "seenTail": { "revision": 1, "id": " ", "version": 1 } }),
        ),
        (
            METHOD_SESSION_MARK_UNREAD,
            json!({ "workspaceId": ws.0, "sessionId": "bad\nid" }),
        ),
        (
            METHOD_SESSION_ACKNOWLEDGE_FAILURE,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "failedUserMsgId": "" }),
        ),
        (
            METHOD_SESSION_SUGGEST_TITLE,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "attemptId": "a1", "action": "bogus" }),
        ),
        (
            METHOD_SESSION_SET_TAB_CLOSED,
            json!({ "workspaceId": ws.0, "sessionId": tab_a, "closed": true, "extra": true }),
        ),
        (
            METHOD_SESSION_SET_COLLABORATION_STOPPED,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "stopped": true, "extra": true }),
        ),
        (
            METHOD_SESSION_SET_PARENT,
            json!({ "workspaceId": ws.0, "sessionId": root_b }),
        ),
        (
            METHOD_SESSION_SET_STATUS,
            json!({ "workspaceId": ws.0, "sessionIds": [], "status": { "kind": "pin", "pinned": true } }),
        ),
        (
            METHOD_SESSION_UNDO_STATUS,
            json!({ "workspaceId": ws.0, "operationId": " ", "sessionIds": [root_a] }),
        ),
        (
            METHOD_SESSION_TERMINATE,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "expectedRuntimeId": "rt-1",
                "expectedAgentInstanceId": "inst-1"
            }),
        ),
    ] {
        let resp = ui.request(req_id(), method, bad_params).await;
        let err = resp
            .get("error")
            .unwrap_or_else(|| panic!("{method}: expected -32602, got {resp}"));
        assert_eq!(err["code"], error_codes::INVALID_PARAMS, "{method}: {resp}");
    }

    // 2. Real backed mutations on seeded local sessions.
    let unread = ui
        .request(
            req_id(),
            METHOD_SESSION_MARK_UNREAD,
            json!({ "workspaceId": ws.0, "sessionId": root_a }),
        )
        .await;
    assert!(unread.get("error").is_none(), "markUnread: {unread}");
    let unread_res: SessionMarkUnreadResult =
        serde_json::from_value(unread["result"].clone()).expect("markUnread res");
    assert!(unread_res.marked_unread);

    let read = ui
        .request(
            req_id(),
            METHOD_SESSION_MARK_READ,
            json!({ "workspaceId": ws.0, "sessionId": root_a }),
        )
        .await;
    assert!(read.get("error").is_none(), "markRead: {read}");
    let read_res: SessionMarkReadResult =
        serde_json::from_value(read["result"].clone()).expect("markRead res");
    assert!(read_res.marked);

    let ack_stale = ui
        .request(
            req_id(),
            METHOD_SESSION_ACKNOWLEDGE_FAILURE,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "failedUserMsgId": "err-old" }),
        )
        .await;
    assert_rpc_err(&ack_stale, error_codes::CONFLICT, "stale", "ack stale");

    let ack_ok = ui
        .request(
            req_id(),
            METHOD_SESSION_ACKNOWLEDGE_FAILURE,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "failedUserMsgId": "err-1" }),
        )
        .await;
    assert!(ack_ok.get("error").is_none(), "ack ok: {ack_ok}");
    let ack_res: SessionAcknowledgeFailureResult =
        serde_json::from_value(ack_ok["result"].clone()).expect("ack res");
    assert!(ack_res.acknowledged);

    // Reparent and explicit null detach succeed live over UDS now that
    // `meta_session_actions::field_ops` allows `parentConversationId`.
    let reparent = ui
        .request(
            req_id(),
            METHOD_SESSION_SET_PARENT,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_b,
                "parentConversationId": root_a
            }),
        )
        .await;
    assert!(
        reparent.get("error").is_none(),
        "reparent failed: {reparent}"
    );
    assert_eq!(reparent["result"]["sessionId"], root_b);
    assert_eq!(reparent["result"]["parentConversationId"], root_a);

    // Cycle check: root_a -> root_b while root_b -> root_a must be rejected.
    let cycle = ui
        .request(
            req_id(),
            METHOD_SESSION_SET_PARENT,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "parentConversationId": root_b
            }),
        )
        .await;
    assert_rpc_err(
        &cycle,
        error_codes::INVALID_PARAMS,
        "invalidRequest",
        "reparent cycle",
    );

    let detach = ui
        .request(
            req_id(),
            METHOD_SESSION_SET_PARENT,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_b,
                "parentConversationId": null
            }),
        )
        .await;
    assert!(detach.get("error").is_none(), "detach failed: {detach}");
    assert_eq!(detach["result"]["sessionId"], root_b);
    assert!(
        detach["result"]["parentConversationId"].is_null(),
        "detach: {detach}"
    );

    let tab_stale = ui
        .request(
            req_id(),
            METHOD_SESSION_SET_TAB_CLOSED,
            json!({
                "workspaceId": ws.0,
                "sessionId": tab_a,
                "closed": true,
                "expectedParentSessionId": root_b
            }),
        )
        .await;
    assert_rpc_err(
        &tab_stale,
        error_codes::CONFLICT,
        "stale",
        "tab stale parent",
    );

    let tab_close = ui
        .request(
            req_id(),
            METHOD_SESSION_SET_TAB_CLOSED,
            json!({
                "workspaceId": ws.0,
                "sessionId": tab_a,
                "closed": true,
                "expectedParentSessionId": root_a
            }),
        )
        .await;
    assert!(tab_close.get("error").is_none(), "tab close: {tab_close}");
    let tab_res: SessionSetTabClosedResult =
        serde_json::from_value(tab_close["result"].clone()).expect("tab res");
    assert!(tab_res.closed);

    let pin_single = ui
        .request(
            req_id(),
            METHOD_SESSION_SET_STATUS,
            json!({
                "workspaceId": ws.0,
                "sessionIds": [root_a],
                "status": { "kind": "pin", "pinned": true }
            }),
        )
        .await;
    assert!(pin_single.get("error").is_none(), "pin: {pin_single}");
    let pin_res: SessionSetStatusResult =
        serde_json::from_value(pin_single["result"].clone()).expect("pin res");
    assert_eq!(pin_res.operation_id, None);
    assert_eq!(pin_res.items.len(), 1);
    assert!(pin_res.items[0].ok);

    let batch_stale = ui
        .request(
            req_id(),
            METHOD_SESSION_SET_STATUS,
            json!({
                "workspaceId": ws.0,
                "sessionIds": [root_a, root_b],
                "status": { "kind": "pin", "pinned": false },
                "expectedRevisions": { "root-a": 999999 }
            }),
        )
        .await;
    assert!(batch_stale.get("error").is_none(), "batch: {batch_stale}");
    let batch_res: SessionSetStatusResult =
        serde_json::from_value(batch_stale["result"].clone()).expect("batch res");
    assert_eq!(batch_res.items.len(), 2);
    assert!(
        batch_res
            .items
            .iter()
            .any(|i| i.session_id.0 == root_a && !i.ok)
    );
    assert!(
        batch_res
            .items
            .iter()
            .any(|i| i.session_id.0 == root_b && i.ok)
    );

    // P0 control-lane terminate against idle session fails honestly with stale.
    let term = ui
        .request(
            req_id(),
            METHOD_SESSION_TERMINATE,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "expectedRuntimeId": "rt-stale",
                "expectedAgentInstanceId": "inst-stale",
                "expectedTurnId": null
            }),
        )
        .await;
    assert_rpc_err(&term, error_codes::CONFLICT, "stale", "terminate stale");

    // 3. Honest delegation for editAndResend, fork, goal, suggestTitle, proposal/decide,
    // retrySync, setCollaborationStopped, undoStatus, and unsupported status kinds.
    let edit_override = ui
        .request(
            req_id(),
            METHOD_SESSION_EDIT_AND_RESEND,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "expectedUserTurnId": "u1",
                "replacementUserTurnId": "u2",
                "prompt": "edited",
                "runConfig": { "modelId": "m1" }
            }),
        )
        .await;
    assert_rpc_err(
        &edit_override,
        error_codes::UNAVAILABLE,
        "unsupported",
        "editAndResend runConfig override",
    );

    let edit_bad_id = ui
        .request(
            req_id(),
            METHOD_SESSION_EDIT_AND_RESEND,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "expectedUserTurnId": "u1",
                "replacementUserTurnId": "u2",
                "prompt": "edited"
            }),
        )
        .await;
    assert_rpc_err(
        &edit_bad_id,
        error_codes::INVALID_PARAMS,
        "invalidRequest",
        "editAndResend unbound replacement id",
    );

    let fork = ui
        .request(
            req_id(),
            METHOD_SESSION_FORK,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "sourceTurnId": "missing-turn",
                "targetSessionId": FORK_UUID
            }),
        )
        .await;
    assert!(
        fork.get("error").is_some(),
        "fork missing turn must fail honestly: {fork}"
    );

    let goal = ui
        .request(
            req_id(),
            METHOD_SESSION_GOAL,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "action": "pause"
            }),
        )
        .await;
    assert!(goal.get("error").is_none(), "goal pause failed: {goal}");
    let goal_res: SessionGoalResult =
        serde_json::from_value(goal["result"].clone()).expect("goal res");
    assert_eq!(goal_res.session_id.0, root_a);
    assert_eq!(goal_res.action, SessionGoalAction::Pause);
    assert!(goal_res.accepted);
    assert_eq!(goal_res.disposition, "queued");

    for (method, params) in [
        (
            METHOD_SESSION_RETRY_SYNC,
            json!({ "workspaceId": ws.0, "sessionId": root_a }),
        ),
        (
            METHOD_PROPOSAL_DECIDE,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "turnId": "t1",
                "itemId": "i1",
                "proposalId": "p1",
                "expectedFingerprint": VALID_HEX64,
                "decision": "accept"
            }),
        ),
        (
            METHOD_SESSION_SUGGEST_TITLE,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "attemptId": "att-1",
                "action": "cancel"
            }),
        ),
        (
            METHOD_SESSION_SET_COLLABORATION_STOPPED,
            json!({
                "workspaceId": ws.0,
                "sessionId": root_a,
                "stopped": true
            }),
        ),
        (
            METHOD_SESSION_SET_STATUS,
            json!({
                "workspaceId": ws.0,
                "sessionIds": [root_a],
                "status": { "kind": "group", "groupId": "grp-1" }
            }),
        ),
        (
            METHOD_SESSION_SET_STATUS,
            json!({
                "workspaceId": ws.0,
                "sessionIds": [root_a],
                "status": { "kind": "snooze", "snoozedUntilMs": 9_999_999_999u64 }
            }),
        ),
        (
            METHOD_SESSION_SET_STATUS,
            json!({
                "workspaceId": ws.0,
                "sessionIds": [root_a],
                "status": { "kind": "complete" }
            }),
        ),
        (
            METHOD_SESSION_UNDO_STATUS,
            json!({
                "workspaceId": ws.0,
                "operationId": "op-1",
                "sessionIds": [root_a]
            }),
        ),
    ] {
        let resp = ui.request(req_id(), method, params).await;
        assert_rpc_err(&resp, error_codes::UNAVAILABLE, "unsupported", method);
    }

    // Wrong workspace rejected with unauthorized.
    let foreign = ui
        .request(
            req_id(),
            METHOD_SESSION_MARK_READ,
            json!({ "workspaceId": "lw_other", "sessionId": root_a }),
        )
        .await;
    assert_rpc_err(
        &foreign,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "foreign workspace",
    );

    // 16. session/upsertTurn: writes colleague direct request user + card turns idempotently.
    // Connect a local DesktopHost responder (answering host/auth-token with null, matching
    // real Electron Main in local-only mode) so anonymous local Roost writer seed initializes.
    let mut host_pipe = Pipe::connect(&socket).await;
    {
        let reply = host_pipe
            .request(
                1,
                METHOD_INITIALIZE,
                serde_json::to_value(InitializeParams {
                    protocol_version: APP_PROTOCOL_VERSION,
                    role: ClientRole::DesktopHost,
                    token: "host-p3g".to_owned(),
                    client_instance_id: "canon-p3g-host".to_owned(),
                    invocation_token: None,
                    capabilities: vec!["raw-pipe-v1".to_owned()],
                    client_name: Some("test-host".to_owned()),
                    client_version: Some("0.1.0".to_owned()),
                    resume_connection_id: None,
                    last_ack_id: None,
                })
                .expect("host init params"),
            )
            .await;
        assert!(reply.get("error").is_none(), "host init: {reply}");
        host_pipe
            .send(&JsonRpcNotification::new(
                METHOD_INITIALIZED,
                Some(
                    serde_json::to_value(InitializedNotification::new(
                        APP_PROTOCOL_VERSION,
                        ClientRole::DesktopHost,
                    ))
                    .expect("host initialized"),
                ),
            ))
            .await;
    }
    let host_task = tokio::spawn(async move {
        let mut scratch = [0u8; 4096];
        loop {
            while let Some((frame, used)) =
                WireFrame::try_decode_prefix(&host_pipe.buf).expect("host decode")
            {
                host_pipe.buf.drain(..used);
                if frame.seq_id > host_pipe.ack {
                    host_pipe.ack = frame.seq_id;
                }
                if let Some(msg) = host_pipe.reassembler.push(frame).expect("host push")
                    && msg.kind == WireFrameKind::RpcJson
                {
                    let req: JsonRpcRequest =
                        serde_json::from_slice(&msg.payload).expect("host req");
                    let resp = match req.method.as_str() {
                        METHOD_HOST_AUTH_TOKEN => {
                            JsonRpcResponse::ok(req.id, json!({ "token": null }))
                        }
                        other => panic!("unexpected DesktopHost RPC: {other}"),
                    };
                    host_pipe.send(&resp).await;
                }
            }
            match host_pipe.stream.read(&mut scratch).await {
                Ok(0) | Err(_) => break,
                Ok(n) => host_pipe.buf.extend_from_slice(&scratch[..n]),
            }
        }
    });

    let user_turn_id = "bot_collab_request_user:req_p3g_1";
    let card_turn_id = "bot_collab_request:req_p3g_1";
    let user_turn = json!({
        "id": user_turn_id,
        "role": "user",
        "userId": "local:owner",
        "author": { "v": 1, "kind": "human", "userId": "local:owner", "name": "Owner" },
        "status": "handled",
        "timestamp": "2027-01-01T00:00:00.000Z",
        "fileDiff": [],
        "items": [{
            "type": "text",
            "text": "@Bob check status",
            "spans": [{ "kind": "bot", "start": 0, "end": 4, "botId": "bot-bob", "label": "Bob" }]
        }]
    });
    let card_turn = json!({
        "id": card_turn_id,
        "role": "assistant",
        "timestamp": "2027-01-01T00:00:00.001Z",
        "fileDiff": [],
        "items": [{
            "type": "system_notice",
            "name": "bot_collab_request",
            "meta": {
                "requestId": "req_p3g_1",
                "direction": "outgoing",
                "toBotId": "bot-bob",
                "toBotName": "Bob",
                "toOwnerUserId": "u-bob",
                "prompt": "check status",
                "createdAt": 1_767_225_600_000_u64
            }
        }]
    });

    let u1: SessionUpsertTurnResult = serde_json::from_value(assert_rpc_ok(
        &ui.request(
            req_id(),
            METHOD_SESSION_UPSERT_TURN,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "turn": user_turn }),
        )
        .await,
        "upsert user turn",
    ))
    .expect("parse upsert user result");
    assert_eq!(
        u1,
        SessionUpsertTurnResult {
            session_id: lody_ports::SessionId(root_a.to_owned()),
            turn_id: user_turn_id.to_owned(),
            matched: true,
            created: true,
        }
    );

    let c1: SessionUpsertTurnResult = serde_json::from_value(assert_rpc_ok(
        &ui.request(
            req_id(),
            METHOD_SESSION_UPSERT_TURN,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "turn": card_turn }),
        )
        .await,
        "upsert card turn",
    ))
    .expect("parse upsert card result");
    assert_eq!(
        c1,
        SessionUpsertTurnResult {
            session_id: lody_ports::SessionId(root_a.to_owned()),
            turn_id: card_turn_id.to_owned(),
            matched: true,
            created: true,
        }
    );

    // Repeating both upserts must be idempotent and never duplicate turns.
    let c2: SessionUpsertTurnResult = serde_json::from_value(assert_rpc_ok(
        &ui.request(
            req_id(),
            METHOD_SESSION_UPSERT_TURN,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "turn": card_turn }),
        )
        .await,
        "upsert card turn repeat",
    ))
    .expect("parse repeat card result");
    assert!(c2.matched && !c2.created);

    // Canonical view/read sees both turns without duplicates.
    let page = assert_rpc_ok(
        &ui.request(
            req_id(),
            METHOD_VIEW_READ,
            json!({
                "query": {
                    "kind": "history",
                    "workspaceId": ws.0,
                    "sessionId": root_a,
                    "projection": "turns"
                },
                "window": { "at": "tail", "rows": 10, "bytes": 32768 }
            }),
        )
        .await,
        "view/read after upsertTurn",
    );
    let ids: Vec<&str> = page["page"]["items"]
        .as_array()
        .expect("history items")
        .iter()
        .filter_map(|row| row["id"].as_str())
        // The earlier goal commands report their outcome asynchronously.
        .filter(|id| *id == user_turn_id || *id == card_turn_id)
        .collect();
    assert_eq!(ids, vec![user_turn_id, card_turn_id]);

    // Foreign userId must fail with unauthorized.
    let mut forged = user_turn.clone();
    forged["userId"] = json!("other:user");
    let forged_resp = ui
        .request(
            req_id(),
            METHOD_SESSION_UPSERT_TURN,
            json!({ "workspaceId": ws.0, "sessionId": root_a, "turn": forged }),
        )
        .await;
    assert_rpc_err(
        &forged_resp,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "forged userId upsertTurn",
    );

    host_task.abort();
    ui.close().await;
    server.shutdown().await;
    state.shutdown_storage().await;
}
