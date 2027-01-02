#![cfg(feature = "desktop-next")]
#![forbid(unsafe_code)]

use lody_app_protocol::commands::{
    DraftClearResult, DraftSaveResult, InputAbandonResult, InputRetryResult, QueueEditResult,
    QueueMoveResult, QueuePromoteResult, QueueWithdrawOutcome, QueueWithdrawResult,
};
use lody_app_protocol::next::{Receipt, WorkspaceAttachResult};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonStartParams, InitializeParams, InitializeResult,
    InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
    METHOD_DRAFT_CLEAR, METHOD_DRAFT_SAVE, METHOD_INITIALIZE, METHOD_INITIALIZED,
    METHOD_INPUT_ABANDON, METHOD_INPUT_RETRY, METHOD_INPUT_SUBMIT, METHOD_INTERACTION_HOLD,
    METHOD_INTERACTION_RESPOND, METHOD_QUEUE_EDIT, METHOD_QUEUE_MOVE, METHOD_QUEUE_PROMOTE,
    METHOD_QUEUE_WITHDRAW, METHOD_WORKSPACE_ATTACH, RequestId, WireFrame, WireFrameKind,
    WireFrameReassembler, error_codes, split_into_wire_chunks,
};
use lody_app_server::transport::start_uds_server;
use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_engine::LoroEngineHub;
use lody_env::{HostEnv, keys};
use lody_ports::data_plane::LocalQueueOp;
use lody_ports::{
    ClockPort, DataPlaneRoom, DataPlaneSyncPort as _, MachineIdentityPort, SequentialIdGenerator,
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
        self.send(&JsonRpcRequest::new(req_id.clone(), method, Some(params)))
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
                client_instance_id: "canon-p3c-test".to_owned(),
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
async fn phase3c_canonical_commands_roundtrip_over_uds_with_real_jsonrpc_errors() {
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

    let ws = WorkspaceId("lw_p3c".to_owned());
    let sid = "s-p3c";
    let input_a = uuid::Uuid::from_u128(0x101).to_string();
    let input_b = uuid::Uuid::from_u128(0x102).to_string();
    let input_c = uuid::Uuid::from_u128(0x103).to_string();
    let unknown_id = uuid::Uuid::from_u128(0x999).to_string();

    let (cid_a, cid_b) = {
        let hub = LoroEngineHub::open_dir(&dir, machine_id.clone()).expect("open hub");
        let machine_key = format!("machine-{}", machine_id.0);
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, machine_id.0),
        };
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["m", &machine_key, "ownerUserId"], &json!("local:owner"))],
        )
        .expect("seed machine owner");
        hub.flock_put_batch(
            &ws,
            &mf_room,
            &[(
                &["agentConfig", "cfg-override"],
                &json!({
                    "id": "cfg-override",
                    "machineId": machine_id.0,
                    "cliType": "custom",
                    "agentType": "codex",
                    "enabled": true
                }),
            )],
        )
        .expect("seed override agent config");
        hub.create_loro_session_meta(
            &ws,
            sid,
            &BTreeMap::from([
                ("id".to_owned(), json!(sid)),
                ("machineId".to_owned(), json!(machine_id.0)),
                ("userId".to_owned(), json!("local:owner")),
                ("historyBackend".to_owned(), json!("roost")),
                ("cliType".to_owned(), json!("builtin")),
                ("agentType".to_owned(), json!("claude")),
                ("agentConfigId".to_owned(), json!("cfg-fixture")),
                ("status".to_owned(), json!({"type":"idle"})),
                ("title".to_owned(), json!("Phase 3C canonical test")),
                ("titleSource".to_owned(), json!("user")),
            ]),
        )
        .expect("seed roost session");
        hub.local_roost_queue_op(
            &ws,
            sid,
            "local:owner",
            &input_a,
            LocalQueueOp::Enqueue {
                item: &json!({
                    "userTurnId": input_a,
                    "userId": "local:owner",
                    "task": "first draft",
                    "paused": true,
                    "acpSessionConfig": {
                        "prompt": "first draft",
                        "modelId": "model-1",
                        "inputBlocks": [
                            { "type": "text", "text": "first draft" },
                            { "type": "file", "fileName": "spec.md", "mimeType": "text/markdown" }
                        ]
                    }
                }),
                first: false,
            },
        )
        .expect("seed queued draft a");
        hub.local_roost_queue_op(
            &ws,
            sid,
            "local:owner",
            &input_b,
            LocalQueueOp::Enqueue {
                item: &json!({
                    "userTurnId": input_b,
                    "userId": "local:owner",
                    "task": "second draft",
                    "paused": true,
                    "acpSessionConfig": { "prompt": "second draft", "modelId": "model-1" }
                }),
                first: false,
            },
        )
        .expect("seed queued draft b");
        let queue_items = hub
            .local_roost_queue_page(&ws, sid, "local:owner", None)
            .expect("queue page");
        let ids = (
            queue_items["items"][0]["queueItemId"]
                .as_str()
                .expect("cid a")
                .to_owned(),
            queue_items["items"][1]["queueItemId"]
                .as_str()
                .expect("cid b")
                .to_owned(),
        );
        hub.suspend_storage().await.expect("suspend seed hub");
        ids
    };

    let mut cfg =
        AppServerAssemblyConfig::new(dir.clone(), "host-p3c".to_owned(), None, clock.clone(), ids);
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
        br#"{"workspaces":[{"workspaceId":"lw_p3c","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("catalog");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start daemon");

    let socket = tmp.path().join("p3c.sock");
    let server = start_uds_server(&socket, Arc::clone(&state)).expect("uds server");
    let (token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Pipe::connect(&socket).await;
    handshake(&mut ui, &token).await;

    let target = json!({
        "workspaceId": ws.0,
        "sessionId": sid,
        "machineId": machine_id.0,
    });

    // Unattached calls fail closed with a real JSON-RPC CONFLICT error.
    let unattached = ui
        .request(
            2,
            METHOD_DRAFT_SAVE,
            json!({ "target": target, "draftId": "composer", "text": "nope" }),
        )
        .await;
    assert_eq!(unattached["error"]["code"], error_codes::CONFLICT);

    // Attach workspace scope.
    let attach = ui
        .request(3, METHOD_WORKSPACE_ATTACH, json!({ "workspaceId": ws.0 }))
        .await;
    let attached: WorkspaceAttachResult =
        serde_json::from_value(attach["result"].clone()).expect("attach result");
    assert_eq!(attached.workspace_id, ws);

    // Cross-workspace target is rejected with UNAUTHORIZED.
    let wrong_ws = ui
        .request(
            4,
            METHOD_DRAFT_SAVE,
            json!({
                "target": {
                    "workspaceId": "lw_other",
                    "sessionId": sid,
                    "machineId": machine_id.0,
                },
                "draftId": "composer",
                "text": "nope",
            }),
        )
        .await;
    assert_eq!(wrong_ws["error"]["code"], error_codes::UNAUTHORIZED);

    // Draft save -> stale CAS rejection -> update -> clear.
    let saved_v1: DraftSaveResult = serde_json::from_value(
        ui.request(
            10,
            METHOD_DRAFT_SAVE,
            json!({ "target": target, "draftId": "composer", "text": "hello draft" }),
        )
        .await["result"]
            .clone(),
    )
    .expect("draft save v1");
    assert_eq!(saved_v1.version, 1);

    let stale_draft = ui
        .request(
            11,
            METHOD_DRAFT_SAVE,
            json!({
                "target": target,
                "draftId": "composer",
                "expectedVersion": 99,
                "text": "stale"
            }),
        )
        .await;
    assert_eq!(stale_draft["error"]["code"], error_codes::CONFLICT);

    let saved_v2: DraftSaveResult = serde_json::from_value(
        ui.request(
            12,
            METHOD_DRAFT_SAVE,
            json!({
                "target": target,
                "draftId": "composer",
                "expectedVersion": 1,
                "text": "updated draft"
            }),
        )
        .await["result"]
            .clone(),
    )
    .expect("draft save v2");
    assert_eq!(saved_v2.version, 2);

    let cleared: DraftClearResult = serde_json::from_value(
        ui.request(
            13,
            METHOD_DRAFT_CLEAR,
            json!({ "target": target, "draftId": "composer", "expectedVersion": 2 }),
        )
        .await["result"]
            .clone(),
    )
    .expect("draft clear");
    assert!(cleared.cleared);

    // queue/edit: Start -> Renew -> Save (preserving quotes/attachments/config) -> stale Cancel.
    let started: QueueEditResult = serde_json::from_value(
        ui.request(
            20,
            METHOD_QUEUE_EDIT,
            json!({
                "target": target,
                "queueItemId": cid_a,
                "inputId": input_a,
                "action": "start",
                "requestId": "req-start-1",
            }),
        )
        .await["result"]
            .clone(),
    )
    .expect("queue edit start");
    assert!(started.editing);
    assert!(started.has_attachments);
    let tok1 = started.edit_token.clone().expect("edit token");
    let ver1 = started.version.clone().expect("version");

    clock.advance_ms(500);
    let renewed: QueueEditResult = serde_json::from_value(
        ui.request(
            21,
            METHOD_QUEUE_EDIT,
            json!({
                "target": target,
                "queueItemId": cid_a,
                "inputId": input_a,
                "action": "renew",
                "editToken": tok1,
            }),
        )
        .await["result"]
            .clone(),
    )
    .expect("queue edit renew");
    assert!(renewed.editing);
    let tok2 = renewed.edit_token.clone().expect("renewed token");
    let ver2 = renewed.version.clone().expect("renewed version");

    // Pre-renew version must be rejected as stale after Renew rotated editingStartedAt.
    let stale_ver = ui
        .request(
            21,
            METHOD_QUEUE_EDIT,
            json!({
                "target": target,
                "queueItemId": cid_a,
                "inputId": input_a,
                "action": "save",
                "editToken": tok2,
                "expectedVersion": ver1,
                "operationId": "op-stale-ver",
                "text": "should reject",
            }),
        )
        .await;
    assert_eq!(stale_ver["error"]["code"], error_codes::CONFLICT);

    let saved_resp = ui
        .request(
            22,
            METHOD_QUEUE_EDIT,
            json!({
                "target": target,
                "queueItemId": cid_a,
                "inputId": input_a,
                "action": "save",
                "editToken": tok2,
                "expectedVersion": ver2,
                "operationId": "op-save-1",
                "text": "edited with quote",
                "quotes": [{ "id": "q-1", "text": "quoted snippet" }],
                "runConfig": { "modelId": "model-2" },
            }),
        )
        .await;
    assert!(
        saved_resp.get("result").is_some(),
        "save failed: {saved_resp}"
    );
    let saved: QueueEditResult =
        serde_json::from_value(saved_resp["result"].clone()).expect("queue edit save");
    assert!(!saved.editing);
    assert_eq!(saved.text.as_deref(), Some("edited with quote"));
    assert_eq!(saved.operation_id.as_deref(), Some("op-save-1"));
    assert!(saved.has_quotes);
    assert!(saved.has_attachments);

    let stale_cancel = ui
        .request(
            23,
            METHOD_QUEUE_EDIT,
            json!({
                "target": target,
                "queueItemId": cid_a,
                "inputId": input_a,
                "action": "cancel",
                "editToken": tok2,
            }),
        )
        .await;
    assert_eq!(stale_cancel["error"]["code"], error_codes::CONFLICT);

    // queue/move: reorder b before a.
    let moved: QueueMoveResult = serde_json::from_value(
        ui.request(
            30,
            METHOD_QUEUE_MOVE,
            json!({
                "target": target,
                "queueItemId": cid_b,
                "inputId": input_b,
                "beforeQueueItemId": cid_a,
            }),
        )
        .await["result"]
            .clone(),
    )
    .expect("queue move");
    assert!(moved.moved);

    // queue/promote: stale interruptExpectedTurnId returns promoted=false without pausing queue.
    let stale_promote: QueuePromoteResult = serde_json::from_value(
        ui.request(
            31,
            METHOD_QUEUE_PROMOTE,
            json!({
                "target": target,
                "queueItemId": cid_a,
                "inputId": input_a,
                "interruptExpectedTurnId": "turn-does-not-exist",
            }),
        )
        .await["result"]
            .clone(),
    )
    .expect("stale promote");
    assert!(!stale_promote.promoted);
    assert!(stale_promote.interrupted_turn_id.is_none());
    assert!(!stale_promote.queue_paused);

    // queue/withdraw: withdraws b once, second withdraw reports Missing.
    let withdrawn: QueueWithdrawResult = serde_json::from_value(
        ui.request(
            32,
            METHOD_QUEUE_WITHDRAW,
            json!({
                "target": target,
                "queueItemId": cid_b,
                "inputId": input_b,
            }),
        )
        .await["result"]
            .clone(),
    )
    .expect("queue withdraw");
    assert_eq!(withdrawn.outcome, QueueWithdrawOutcome::Withdrawn);

    let withdrawn_again: QueueWithdrawResult = serde_json::from_value(
        ui.request(
            33,
            METHOD_QUEUE_WITHDRAW,
            json!({
                "target": target,
                "queueItemId": cid_b,
                "inputId": input_b,
            }),
        )
        .await["result"]
            .clone(),
    )
    .expect("queue withdraw again");
    assert_eq!(withdrawn_again.outcome, QueueWithdrawOutcome::Missing);

    // input/retry returns NOT_FOUND for an unknown ID.
    let retry_missing = ui
        .request(
            40,
            METHOD_INPUT_RETRY,
            json!({ "target": target, "inputId": unknown_id }),
        )
        .await;
    assert_eq!(retry_missing["error"]["code"], error_codes::NOT_FOUND);

    // input/abandon requires acknowledgeRemoteMayRun=true.
    let abandon_unack = ui
        .request(
            41,
            METHOD_INPUT_ABANDON,
            json!({
                "target": target,
                "inputId": input_c,
                "acknowledgeRemoteMayRun": false,
            }),
        )
        .await;
    assert_eq!(abandon_unack["error"]["code"], error_codes::INVALID_PARAMS);

    // input/abandon returns abandoned=false, receipt=unknown for untracked valid UUID.
    let abandon_missing: InputAbandonResult = serde_json::from_value(
        ui.request(
            42,
            METHOD_INPUT_ABANDON,
            json!({
                "target": target,
                "inputId": input_c,
                "acknowledgeRemoteMayRun": true,
            }),
        )
        .await["result"]
            .clone(),
    )
    .expect("abandon missing");
    assert!(!abandon_missing.abandoned);
    assert_eq!(abandon_missing.receipt, Receipt::Unknown);

    // input/retry on queued draft a returns Accepted without re-sending.
    let retry_queued: InputRetryResult = serde_json::from_value(
        ui.request(
            43,
            METHOD_INPUT_RETRY,
            json!({ "target": target, "inputId": input_a }),
        )
        .await["result"]
            .clone(),
    )
    .expect("retry queued");
    assert_eq!(retry_queued.receipt, Receipt::Accepted);
    assert!(!retry_queued.retried);

    // interaction/respond rejects forged bindingToken with CONFLICT and empty token with INVALID_PARAMS.
    let forged_token = ui
        .request(
            50,
            METHOD_INTERACTION_RESPOND,
            json!({
                "target": target,
                "requestId": "perm-1",
                "bindingToken": "bt_0000000000000000000000000000000000000000000000000000000000000000",
                "answer": { "kind": "cancel" },
            }),
        )
        .await;
    assert_eq!(forged_token["error"]["code"], error_codes::CONFLICT);

    let empty_token = ui
        .request(
            51,
            METHOD_INTERACTION_RESPOND,
            json!({
                "target": target,
                "requestId": "perm-1",
                "bindingToken": "",
                "answer": { "kind": "cancel" },
            }),
        )
        .await;
    assert_eq!(empty_token["error"]["code"], error_codes::INVALID_PARAMS);

    // interaction/hold rejects forged bindingToken with CONFLICT and empty token with INVALID_PARAMS.
    let forged_hold = ui
        .request(
            52,
            METHOD_INTERACTION_HOLD,
            json!({
                "target": target,
                "requestId": "perm-1",
                "bindingToken": "bt_0000000000000000000000000000000000000000000000000000000000000000",
            }),
        )
        .await;
    assert_eq!(forged_hold["error"]["code"], error_codes::CONFLICT);

    let empty_hold = ui
        .request(
            53,
            METHOD_INTERACTION_HOLD,
            json!({
                "target": target,
                "requestId": "perm-1",
                "bindingToken": "",
            }),
        )
        .await;
    assert_eq!(empty_hold["error"]["code"], error_codes::INVALID_PARAMS);

    // input/submit with allowlisted per-turn runConfig overrides succeeds and retries idempotently.
    let override_input_id = uuid::Uuid::from_u128(0x201).to_string();
    let override_submit_params = json!({
        "target": target,
        "inputId": override_input_id,
        "text": "override turn",
        "mode": "queue",
        "runConfig": {
            "agentConfigId": "cfg-override",
            "modeId": "plan",
            "modelId": "model-override",
            "configOptionValues": { "effort": "high", "fast": false },
            "mcpServerIds": ["mcp-a"],
            "memory": { "providerId": "nowledge-mem", "memoryId": "mem-9" },
            "agentRoleId": "role-1",
            "agentRoleRevision": 2
        }
    });
    let override_resp = ui
        .request(60, METHOD_INPUT_SUBMIT, override_submit_params.clone())
        .await;
    assert!(
        override_resp.get("result").is_some(),
        "override submit failed: {override_resp}"
    );
    let override_retry = ui
        .request(61, METHOD_INPUT_SUBMIT, override_submit_params)
        .await;
    assert!(
        override_retry.get("result").is_some(),
        "override retry failed: {override_retry}"
    );

    // Disallowed keys, unpaired agentRoleRevision, and unknown agentConfigId fail closed.
    for (req_id, bad_cfg) in [
        (62, json!({ "cliType": "evil" })),
        (63, json!({ "agentRoleSnapshot": { "name": "Spoofed" } })),
        (64, json!({ "env": { "SECRET": "1" } })),
        (65, json!({ "customAcp": { "command": "/bin/sh" } })),
        (66, json!({ "agentRoleRevision": 2 })),
        (67, json!({ "agentConfigId": "cfg-does-not-exist" })),
    ] {
        let bad_resp = ui
            .request(
                req_id,
                METHOD_INPUT_SUBMIT,
                json!({
                    "target": target,
                    "inputId": uuid::Uuid::from_u128(0x300 + u128::from(req_id)).to_string(),
                    "text": "should fail",
                    "mode": "queue",
                    "runConfig": bad_cfg,
                }),
            )
            .await;
        assert_eq!(
            bad_resp["error"]["code"],
            error_codes::INVALID_PARAMS,
            "req {req_id} must fail with INVALID_PARAMS: {bad_resp}"
        );
    }

    ui.close().await;
    drop(server);
    state.agent_subsystem.shutdown().await;
    state.shutdown_storage().await;

    // Confirm the persisted item (in queue or already promoted to history) captured every
    // allowlisted override and resolved cliType/agentType from the machine config store.
    let hub = LoroEngineHub::open_dir(&dir, machine_id).expect("reopen hub");
    let mq = hub
        .read_loro_session_mq_entries(&ws, sid)
        .expect("read mq entries");
    let history = hub
        .roost_read_raw_entries(&ws, sid)
        .expect("read roost history");
    let cfg = mq
        .iter()
        .find(|entry| entry["userTurnId"] == override_input_id)
        .map(|entry| entry["acpSessionConfig"].clone())
        .or_else(|| {
            history
                .iter()
                .find(|entry| entry["id"] == override_input_id && entry["role"] == "user")
                .map(|entry| entry["inputConfig"].clone())
        })
        .expect("persisted override input in queue or history");
    assert_eq!(cfg["agentConfigId"], json!("cfg-override"));
    assert_eq!(cfg["cliType"], json!("custom"));
    assert_eq!(cfg["agentType"], json!("codex"));
    assert_eq!(cfg["modeId"], json!("plan"));
    assert_eq!(cfg["modelId"], json!("model-override"));
    assert_eq!(
        cfg["configOptionValues"],
        json!({ "effort": "high", "fast": false })
    );
    assert_eq!(cfg["mcpServerIds"], json!(["mcp-a"]));
    assert_eq!(
        cfg["memory"],
        json!({ "providerId": "nowledge-mem", "memoryId": "mem-9" })
    );
    assert_eq!(cfg["agentRoleId"], json!("role-1"));
    assert_eq!(cfg["agentRoleRevision"], json!(2));
    assert!(cfg.get("agentRoleSnapshot").is_none());
    hub.suspend_storage().await.expect("suspend reopened hub");
}
