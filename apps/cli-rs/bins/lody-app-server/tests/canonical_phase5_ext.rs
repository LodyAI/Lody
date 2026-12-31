#![cfg(feature = "desktop-next")]
#![forbid(unsafe_code)]

use lody_app_protocol::ext_commands::{
    DocEditResult, DocOpenResult, MachinePingResult, SurfaceUpdateResult,
};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonStartParams, InitializeParams, InitializeResult,
    InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
    METHOD_DOC_CLOSE, METHOD_DOC_EDIT, METHOD_DOC_OPEN, METHOD_DOC_READ, METHOD_INITIALIZE,
    METHOD_INITIALIZED, METHOD_MACHINE_PING, METHOD_MACHINE_RESTART, METHOD_MACHINE_SAMPLE,
    METHOD_MACHINE_UPGRADE, METHOD_PLUGIN_INVOKE, METHOD_PUSH_REGISTER, METHOD_PUSH_UNREGISTER,
    METHOD_SHARE_INTAKE, METHOD_SHARE_PUBLISH, METHOD_SURFACE_UPDATE, METHOD_WORKSPACE_ATTACH,
    RequestId, WireFrame, WireFrameKind, WireFrameReassembler, authorize_role_method, error_codes,
    is_canonical_ui_control_method, is_canonical_ui_method, split_into_wire_chunks,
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
use std::fs;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const DAY: &str = "2026-02-28";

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

async fn handshake(pipe: &mut Pipe, role: ClientRole, token: &str, instance_id: &str) {
    let reply = pipe
        .request(
            1,
            METHOD_INITIALIZE,
            serde_json::to_value(InitializeParams {
                protocol_version: APP_PROTOCOL_VERSION,
                role,
                token: token.to_owned(),
                client_instance_id: instance_id.to_owned(),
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
    assert_eq!(init.role, role);
    pipe.send(&JsonRpcNotification::new(
        METHOD_INITIALIZED,
        Some(
            serde_json::to_value(InitializedNotification::new(APP_PROTOCOL_VERSION, role))
                .expect("initialized"),
        ),
    ))
    .await;
}

fn assert_rpc_err(resp: &Value, expected_code: i64, expected_wire: &str, label: &str) {
    let err = resp
        .get("error")
        .unwrap_or_else(|| panic!("{label}: expected error, got {resp}"));
    assert_eq!(err["code"], expected_code, "{label}: {resp}");
    assert_eq!(err["data"]["code"], expected_wire, "{label}: {resp}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn phase5_final_14_ext_methods_role_isolation_and_doc_roundtrip_over_uds() {
    let ui_11 = [
        METHOD_DOC_OPEN,
        METHOD_DOC_READ,
        METHOD_DOC_EDIT,
        METHOD_DOC_CLOSE,
        METHOD_PLUGIN_INVOKE,
        METHOD_MACHINE_PING,
        METHOD_MACHINE_SAMPLE,
        METHOD_MACHINE_RESTART,
        METHOD_MACHINE_UPGRADE,
        METHOD_SURFACE_UPDATE,
        METHOD_SHARE_PUBLISH,
    ];
    let host_3 = [
        METHOD_PUSH_REGISTER,
        METHOD_PUSH_UNREGISTER,
        METHOD_SHARE_INTAKE,
    ];

    for method in ui_11 {
        assert!(is_canonical_ui_method(method), "{method}");
        assert!(authorize_role_method(ClientRole::UiClient, method).is_ok());
        assert!(authorize_role_method(ClientRole::DesktopHost, method).is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, method).is_err());
        assert_eq!(
            is_canonical_ui_control_method(method),
            method == METHOD_DOC_CLOSE,
            "{method}"
        );
    }
    for method in host_3 {
        assert!(!is_canonical_ui_method(method), "{method}");
        assert!(authorize_role_method(ClientRole::DesktopHost, method).is_ok());
        assert!(authorize_role_method(ClientRole::UiClient, method).is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, method).is_err());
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

    let ws = WorkspaceId("lw_p52a".to_owned());
    {
        let hub = LoroEngineHub::open_dir(&dir, machine_id.clone()).expect("open hub");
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
        dir.clone(),
        "host-p52a".to_owned(),
        None,
        clock.clone(),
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
        dir.join("local-identity.json"),
        br#"{"userId":"local:owner"}"#,
    )
    .expect("identity");
    fs::write(
        dir.join("workspace-catalog.json"),
        br#"{"workspaces":[{"workspaceId":"lw_p52a","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("catalog");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start daemon");

    let socket = tmp.path().join("p52a.sock");
    let server = start_uds_server(&socket, Arc::clone(&state)).expect("uds server");
    let (ui_token, _) = state.tokens.mint_ui_token(
        state.ports.ids.as_ref(),
        state.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Pipe::connect(&socket).await;
    handshake(&mut ui, ClientRole::UiClient, &ui_token, "canon-p52a-ui").await;

    let mut next_id = 10u32;
    let mut req_id = || {
        let id = next_id;
        next_id += 1;
        id
    };

    // 1. UiClient is forbidden from invoking DesktopHost-only push/* and share/intake.
    for method in host_3 {
        let resp = ui.request(req_id(), method, json!({})).await;
        let err = resp.get("error").expect("forbidden error");
        assert_eq!(err["code"], error_codes::FORBIDDEN, "{method}: {resp}");
    }

    let attach = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": ws.0 }),
        )
        .await;
    assert!(attach.get("error").is_none(), "attach failed: {attach}");

    // 2. Real Today daily outline open -> read -> edit (append + replace + setTodo) -> read -> close.
    let open = ui
        .request(
            req_id(),
            METHOD_DOC_OPEN,
            json!({ "workspaceId": ws.0, "binding": "dailyOutline", "date": DAY }),
        )
        .await;
    assert!(open.get("error").is_none(), "doc/open failed: {open}");
    let open_res: DocOpenResult = serde_json::from_value(open["result"].clone()).expect("open res");
    let handle = open_res.handle;

    let initial = ui
        .request(
            req_id(),
            METHOD_DOC_READ,
            json!({ "workspaceId": ws.0, "handle": handle }),
        )
        .await;
    assert!(initial.get("error").is_none(), "doc/read failed: {initial}");
    assert_eq!(initial["result"]["items"], json!([]));
    assert_eq!(initial["result"]["writable"], true);
    let init_version = initial["result"]["version"].as_str().expect("version");
    let init_op = initial["result"]["operationId"].as_str().expect("op id");

    let appended = ui
        .request(
            req_id(),
            METHOD_DOC_EDIT,
            json!({
                "workspaceId": ws.0,
                "handle": handle,
                "version": init_version,
                "operationId": init_op,
                "change": { "kind": "append", "text": "hello world" }
            }),
        )
        .await;
    assert!(
        appended.get("error").is_none(),
        "doc/edit append failed: {appended}"
    );
    let edit_res: DocEditResult =
        serde_json::from_value(appended["result"].clone()).expect("edit res");
    assert_eq!(edit_res.state, "saved");
    let anchor = edit_res.anchor.expect("anchor");

    let after_append = ui
        .request(
            req_id(),
            METHOD_DOC_READ,
            json!({ "workspaceId": ws.0, "handle": handle, "operationIds": [init_op] }),
        )
        .await;
    assert!(
        after_append.get("error").is_none(),
        "doc/read 2 failed: {after_append}"
    );
    assert_eq!(after_append["result"]["items"][0]["text"], "hello world");
    assert_eq!(
        after_append["result"]["appliedOperationIds"],
        json!([init_op])
    );
    let v2 = after_append["result"]["version"].as_str().expect("v2");
    let op2 = after_append["result"]["operationId"].as_str().expect("op2");

    let todo = ui
        .request(
            req_id(),
            METHOD_DOC_EDIT,
            json!({
                "workspaceId": ws.0,
                "handle": handle,
                "version": v2,
                "operationId": op2,
                "change": { "kind": "setTodo", "anchor": anchor, "state": "done" }
            }),
        )
        .await;
    assert!(
        todo.get("error").is_none(),
        "doc/edit setTodo failed: {todo}"
    );
    assert_eq!(todo["result"]["state"], "saved");

    let after_todo = ui
        .request(
            req_id(),
            METHOD_DOC_READ,
            json!({ "workspaceId": ws.0, "handle": handle, "anchor": anchor }),
        )
        .await;
    assert_eq!(after_todo["result"]["items"][0]["todo"], "done");

    let closed = ui
        .request(
            req_id(),
            METHOD_DOC_CLOSE,
            json!({ "workspaceId": ws.0, "handle": handle }),
        )
        .await;
    assert!(closed.get("error").is_none(), "doc/close failed: {closed}");
    assert!(closed["result"].is_null());

    // Closed handle cannot be read again.
    let read_closed = ui
        .request(
            req_id(),
            METHOD_DOC_READ,
            json!({ "workspaceId": ws.0, "handle": handle }),
        )
        .await;
    assert_rpc_err(
        &read_closed,
        error_codes::CONFLICT,
        "closed",
        "read closed doc",
    );

    // 3. `machine/ping`: local active machine succeeds, foreign machine returns honest unsupported.
    let ping_ok = ui
        .request(
            req_id(),
            METHOD_MACHINE_PING,
            json!({ "workspaceId": ws.0, "machineId": machine_id.0 }),
        )
        .await;
    assert!(
        ping_ok.get("error").is_none(),
        "machine/ping failed: {ping_ok}"
    );
    let ping_res: MachinePingResult =
        serde_json::from_value(ping_ok["result"].clone()).expect("ping res");
    assert!(ping_res.reachable);
    assert_eq!(ping_res.machine_id, machine_id);

    let ping_remote = ui
        .request(
            req_id(),
            METHOD_MACHINE_PING,
            json!({ "workspaceId": ws.0, "machineId": "remote-other" }),
        )
        .await;
    assert_rpc_err(
        &ping_remote,
        error_codes::UNAVAILABLE,
        "unsupported",
        "remote machine/ping",
    );

    // 4. `surface/update`: publish deduplicated visible sessions with server expiry, then clear.
    let surf = ui
        .request(
            req_id(),
            METHOD_SURFACE_UPDATE,
            json!({
                "workspaceId": ws.0,
                "windowId": "main",
                "sessionIds": ["s1", "s1", "s2"],
                "appOpen": true,
                "systemAwake": true,
                "systemUnlocked": true
            }),
        )
        .await;
    assert!(surf.get("error").is_none(), "surface/update failed: {surf}");
    let surf_res: SurfaceUpdateResult =
        serde_json::from_value(surf["result"].clone()).expect("surface res");
    assert_eq!(surf_res.visible_count, 2);
    assert!(!surf_res.cleared);
    assert_eq!(surf_res.expires_at_ms, 1_760_000_060_000);

    let surf_clear = ui
        .request(
            req_id(),
            METHOD_SURFACE_UPDATE,
            json!({
                "workspaceId": ws.0,
                "windowId": "main",
                "sessionIds": []
            }),
        )
        .await;
    assert!(
        surf_clear.get("error").is_none(),
        "surface clear failed: {surf_clear}"
    );
    assert_eq!(surf_clear["result"]["cleared"], true);
    assert_eq!(surf_clear["result"]["visibleCount"], 0);

    // 5. Honest unsupported on unbacked UiClient methods (after strict DTO validation).
    for (method, params) in [
        (
            METHOD_PLUGIN_INVOKE,
            json!({
                "workspaceId": ws.0,
                "pluginId": "com.lody.today",
                "action": "appendEntry",
                "actionVersion": 1,
                "operationId": "op-1",
                "arguments": { "text": "hi" }
            }),
        ),
        (
            METHOD_MACHINE_SAMPLE,
            json!({ "workspaceId": ws.0, "machineId": machine_id.0 }),
        ),
        (
            METHOD_MACHINE_RESTART,
            json!({ "workspaceId": ws.0, "machineId": machine_id.0, "operationId": "rst-1" }),
        ),
        (
            METHOD_MACHINE_UPGRADE,
            json!({
                "workspaceId": ws.0,
                "machineId": machine_id.0,
                "machineGeneration": 1,
                "targetVersion": "2.0.0",
                "operationId": "upg-1",
                "interruptPolicy": "waitForIdle"
            }),
        ),
        (
            METHOD_SHARE_PUBLISH,
            json!({
                "workspaceId": ws.0,
                "requestId": "pub-1",
                "action": "create",
                "kind": "link",
                "itemIds": ["msg-1"]
            }),
        ),
    ] {
        let resp = ui.request(req_id(), method, params).await;
        assert_rpc_err(&resp, error_codes::UNAVAILABLE, "unsupported", method);
    }

    // 6. Strict -32602 validation failures.
    for (method, bad) in [
        (
            METHOD_DOC_OPEN,
            json!({ "workspaceId": ws.0, "binding": "dailyOutline", "date": "bad-date" }),
        ),
        (
            METHOD_DOC_READ,
            json!({ "workspaceId": ws.0, "handle": "h1", "limit": 41 }),
        ),
        (
            METHOD_PLUGIN_INVOKE,
            json!({
                "workspaceId": ws.0,
                "pluginId": "p",
                "action": "a",
                "actionVersion": 0,
                "operationId": "op"
            }),
        ),
        (
            METHOD_SHARE_PUBLISH,
            json!({
                "workspaceId": ws.0,
                "requestId": "pub-bad",
                "action": "create",
                "kind": "link",
                "itemIds": []
            }),
        ),
    ] {
        let resp = ui.request(req_id(), method, bad).await;
        assert_rpc_err(&resp, error_codes::INVALID_PARAMS, "invalidRequest", method);
    }

    ui.close().await;

    // 7. Trusted DesktopHost connection can invoke push/* and share/intake (validates & returns honest unsupported).
    let mut host = Pipe::connect(&socket).await;
    handshake(
        &mut host,
        ClientRole::DesktopHost,
        "host-p52a",
        "canon-p52a-host",
    )
    .await;

    let push_bad = host
        .request(
            10,
            METHOD_PUSH_REGISTER,
            json!({
                "installationId": "inst-1",
                "accountGeneration": 1,
                "channel": "apns",
                "purpose": "liveActivityUpdate",
                "bindingVersion": 1,
                "tokenRef": "tok-opaque-1"
            }),
        )
        .await;
    assert_rpc_err(
        &push_bad,
        error_codes::INVALID_PARAMS,
        "invalidRequest",
        "push/register channel/purpose mismatch",
    );

    let push_ok_shape = host
        .request(
            11,
            METHOD_PUSH_REGISTER,
            json!({
                "installationId": "inst-1",
                "accountGeneration": 1,
                "channel": "apns",
                "purpose": "notification",
                "bindingVersion": 1,
                "tokenRef": "tok-opaque-1"
            }),
        )
        .await;
    assert_rpc_err(
        &push_ok_shape,
        error_codes::UNAVAILABLE,
        "unsupported",
        "push/register",
    );

    let push_unreg = host
        .request(
            12,
            METHOD_PUSH_UNREGISTER,
            json!({
                "installationId": "inst-1",
                "accountGeneration": 1,
                "channel": "apns",
                "purpose": "notification",
                "bindingVersion": 1
            }),
        )
        .await;
    assert_rpc_err(
        &push_unreg,
        error_codes::UNAVAILABLE,
        "unsupported",
        "push/unregister",
    );

    let intake_encrypted = host
        .request(
            13,
            METHOD_SHARE_INTAKE,
            json!({
                "workspaceId": ws.0,
                "accountId": "acct-1",
                "manifestId": "mf-1",
                "inputId": "in-1",
                "intent": "edit",
                "itemCount": 1,
                "ordinaryWorkspaceConfirmed": false
            }),
        )
        .await;
    assert_rpc_err(
        &intake_encrypted,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "share/intake unconfirmed workspace",
    );

    let intake_ok_shape = host
        .request(
            14,
            METHOD_SHARE_INTAKE,
            json!({
                "workspaceId": ws.0,
                "accountId": "acct-1",
                "manifestId": "mf-1",
                "inputId": "in-1",
                "intent": "send",
                "itemCount": 1,
                "ordinaryWorkspaceConfirmed": true
            }),
        )
        .await;
    assert_rpc_err(
        &intake_ok_shape,
        error_codes::UNAVAILABLE,
        "unsupported",
        "share/intake",
    );

    host.close().await;
    server.shutdown().await;
    state.shutdown_storage().await;
}
