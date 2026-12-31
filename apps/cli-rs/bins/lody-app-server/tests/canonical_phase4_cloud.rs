#![cfg(feature = "desktop-next")]
#![forbid(unsafe_code)]

use lody_app_protocol::cloud_commands::{
    ReconnectOutcome, WorkspaceAccessKind, WorkspaceReconnectResult, WorkspaceSelectResult,
};
use lody_app_protocol::next::{
    MESSAGE_BYTES, Position, Query, SessionFilter, SessionGroup, SessionSort, Window,
    WorkspaceAttachResult, WorkspaceDetachResult,
};
use lody_app_protocol::{
    APP_PROTOCOL_VERSION, ClientRole, DaemonStartParams, InitializeParams, InitializeResult,
    InitializedNotification, JsonRpcNotification, JsonRpcRequest, JsonRpcResponse,
    METHOD_ADMISSION_DECIDE, METHOD_AUTH_CANCEL, METHOD_AUTH_RETRY, METHOD_AUTH_SIGN_OUT,
    METHOD_AUTH_START, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_LEDGER_AUDIT,
    METHOD_LEDGER_COMPARE, METHOD_MACHINE_RESOLVE_CONFLICTS, METHOD_PAIRING_START,
    METHOD_VIEW_READ, METHOD_VIEW_WATCH, METHOD_WORKSPACE_ATTACH, METHOD_WORKSPACE_CREATE,
    METHOD_WORKSPACE_DETACH, METHOD_WORKSPACE_RECONNECT, METHOD_WORKSPACE_SELECT, RequestId,
    WireFrame, WireFrameKind, WireFrameReassembler, authorize_role_method, error_codes,
    is_canonical_ui_control_method, is_canonical_ui_method, split_into_wire_chunks,
};
use lody_app_server::transport::start_uds_server;
use lody_app_server::{AppServerAssemblyConfig, build_assembled_server_state};
use lody_env::{HostEnv, keys};
use lody_ports::{ClockPort, MachineIdentityPort, SequentialIdGenerator, VirtualClock};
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
                client_instance_id: "canon-p41-cloud-test".to_owned(),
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

fn assert_rpc_err(resp: &Value, expected_code: i64, expected_wire: &str, label: &str) {
    let err = resp
        .get("error")
        .unwrap_or_else(|| panic!("{label}: expected error, got {resp}"));
    assert_eq!(err["code"], expected_code, "{label}: {resp}");
    assert_eq!(err["data"]["code"], expected_wire, "{label}: {resp}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn phase41_all_12_cloud_e2ee_methods_validate_and_fail_honestly_over_uds() {
    let all_12 = [
        METHOD_AUTH_START,
        METHOD_AUTH_CANCEL,
        METHOD_AUTH_RETRY,
        METHOD_AUTH_SIGN_OUT,
        METHOD_WORKSPACE_SELECT,
        METHOD_WORKSPACE_CREATE,
        METHOD_WORKSPACE_RECONNECT,
        METHOD_PAIRING_START,
        METHOD_ADMISSION_DECIDE,
        METHOD_MACHINE_RESOLVE_CONFLICTS,
        METHOD_LEDGER_AUDIT,
        METHOD_LEDGER_COMPARE,
    ];
    for method in all_12 {
        assert!(is_canonical_ui_method(method), "{method}");
        assert!(authorize_role_method(ClientRole::UiClient, method).is_ok());
        assert!(authorize_role_method(ClientRole::DesktopHost, method).is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, method).is_err());
    }
    assert!(is_canonical_ui_control_method(METHOD_AUTH_CANCEL));
    assert!(is_canonical_ui_control_method(METHOD_AUTH_SIGN_OUT));
    assert!(!is_canonical_ui_control_method(METHOD_AUTH_START));
    assert!(!is_canonical_ui_control_method(METHOD_AUTH_RETRY));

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
    let _machine_id = LocalMachineIdentityStore::new(MachineIdentityConfig {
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

    let mut cfg =
        AppServerAssemblyConfig::new(dir.clone(), "host-p41".to_owned(), None, clock.clone(), ids);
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
        br#"{"workspaces":[{"workspaceId":"lw_p41","role":"owner","state":"active","slug":"local"}]}"#,
    )
    .expect("catalog");
    state
        .ports
        .host_control
        .start_daemon(DaemonStartParams::default(), 1)
        .await
        .expect("start daemon");

    let socket = tmp.path().join("p41.sock");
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

    // 1. Unknown / secret fields and invalid formats rejected with -32602.
    for (method, bad_params) in [
        (
            METHOD_AUTH_START,
            json!({ "attemptId": "a1", "method": "browser", "password": "secret" }),
        ),
        (METHOD_AUTH_CANCEL, json!({ "attemptId": "a\n1" })),
        (METHOD_AUTH_SIGN_OUT, json!({ "token": "secret" })),
        (
            METHOD_WORKSPACE_CREATE,
            json!({ "requestId": "r1", "name": "Team", "slug": "Bad_Slug", "mode": "encrypted" }),
        ),
        (
            METHOD_WORKSPACE_CREATE,
            json!({ "requestId": "r1", "name": "Team", "slug": "team", "mode": "encrypted" }),
        ),
        (
            METHOD_PAIRING_START,
            json!({ "workspaceId": "ws-1", "attemptId": "a1", "pairingString": "secret" }),
        ),
        (
            METHOD_ADMISSION_DECIDE,
            json!({
                "workspaceId": "ws-1",
                "requestId": "r1",
                "deviceId": "d1",
                "observedKeyPackageVersion": "v1",
                "decision": "approve",
                "kek": "nope"
            }),
        ),
        (
            METHOD_MACHINE_RESOLVE_CONFLICTS,
            json!({
                "workspaceId": "ws-1",
                "targetMachineDeviceIdHex": "NOT_HEX",
                "conflictSignerDeviceIdHex": "bb".repeat(32),
                "conflictPosition": 1,
                "localHeadHex": "cc".repeat(32),
                "claimedHeadHex": "dd".repeat(32)
            }),
        ),
        (
            METHOD_LEDGER_AUDIT,
            json!({ "workspaceId": "ws-1", "expectedGenesisHash": "short" }),
        ),
        (
            METHOD_LEDGER_COMPARE,
            json!({ "workspaceId": "ws-1", "leftPosition": 1, "rightPosition": 2, "recordsHex": [] }),
        ),
    ] {
        let resp = ui.request(req_id(), method, bad_params).await;
        let err = resp
            .get("error")
            .unwrap_or_else(|| panic!("{method}: expected -32602, got {resp}"));
        assert_eq!(err["code"], error_codes::INVALID_PARAMS, "{method}: {resp}");
    }

    // 2. Local workspace select & reconnect work honestly against workspace catalog.
    let sel_ok = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_SELECT,
            json!({ "workspaceId": "lw_p41" }),
        )
        .await;
    assert!(sel_ok.get("error").is_none(), "{sel_ok}");
    let sel_res: WorkspaceSelectResult =
        serde_json::from_value(sel_ok["result"].clone()).expect("select result");
    assert!(sel_res.selected);
    assert_eq!(sel_res.access_state, WorkspaceAccessKind::LocalOnly);
    assert!(!sel_res.encrypted);

    let sel_missing = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_SELECT,
            json!({ "workspaceId": "lw_missing" }),
        )
        .await;
    assert_rpc_err(
        &sel_missing,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "workspace/select missing",
    );

    let rec_ok = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_RECONNECT,
            json!({ "workspaceId": "lw_p41" }),
        )
        .await;
    assert!(rec_ok.get("error").is_none(), "{rec_ok}");
    let rec_res: WorkspaceReconnectResult =
        serde_json::from_value(rec_ok["result"].clone()).expect("reconnect result");
    assert_eq!(rec_res.result, ReconnectOutcome::NotApplicable);

    let rec_missing = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_RECONNECT,
            json!({ "workspaceId": "lw_missing" }),
        )
        .await;
    assert_rpc_err(
        &rec_missing,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "workspace/reconnect missing",
    );

    // 3. Unbacked / unconnected cloud & E2EE operations fail honestly with Unsupported (-32005).
    for (method, params) in [
        (
            METHOD_AUTH_START,
            json!({ "attemptId": "a1", "method": "browser" }),
        ),
        (METHOD_AUTH_CANCEL, json!({ "attemptId": "a1" })),
        (METHOD_AUTH_RETRY, json!({})),
        (METHOD_AUTH_SIGN_OUT, json!({ "scope": "currentAccount" })),
        (
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": "ws_cloud" }),
        ),
        (
            METHOD_VIEW_WATCH,
            json!({
                "query": Query::Sessions {
                    workspace_id: lody_ports::WorkspaceId("ws_cloud".to_owned()),
                    filter: SessionFilter::default(),
                    sort: SessionSort::Updated,
                    group: SessionGroup::None,
                },
                "window": Window { at: Position::Head, rows: 10, bytes: MESSAGE_BYTES },
                "push": null,
            }),
        ),
        (
            METHOD_VIEW_READ,
            json!({
                "query": Query::Sessions {
                    workspace_id: lody_ports::WorkspaceId("ws_cloud".to_owned()),
                    filter: SessionFilter::default(),
                    sort: SessionSort::Updated,
                    group: SessionGroup::None,
                },
                "window": Window { at: Position::Head, rows: 10, bytes: MESSAGE_BYTES },
            }),
        ),
        (
            METHOD_WORKSPACE_SELECT,
            json!({ "workspaceId": "ws_cloud" }),
        ),
        (
            METHOD_WORKSPACE_RECONNECT,
            json!({ "workspaceId": "ws_cloud" }),
        ),
        (
            METHOD_WORKSPACE_CREATE,
            json!({ "requestId": "r1", "name": "Team", "slug": "team", "mode": "ordinary" }),
        ),
        (
            METHOD_WORKSPACE_CREATE,
            json!({
                "requestId": "r2",
                "name": "Vault",
                "slug": "vault",
                "mode": "encrypted",
                "accountId": "acct-1"
            }),
        ),
        (METHOD_PAIRING_START, json!({ "attemptId": "p1" })),
        (
            METHOD_PAIRING_START,
            json!({ "workspaceId": "ws_cloud", "attemptId": "p2" }),
        ),
        (
            METHOD_ADMISSION_DECIDE,
            json!({
                "workspaceId": "ws_cloud",
                "requestId": "req-1",
                "deviceId": "dev-1",
                "observedKeyPackageVersion": "pkg-v1",
                "decision": "approve"
            }),
        ),
        (
            METHOD_ADMISSION_DECIDE,
            json!({
                "workspaceId": "ws_cloud",
                "requestId": "req-1",
                "deviceId": "dev-1",
                "observedKeyPackageVersion": "pkg-v1",
                "decision": "reject"
            }),
        ),
        (
            METHOD_MACHINE_RESOLVE_CONFLICTS,
            json!({
                "workspaceId": "ws_cloud",
                "targetMachineDeviceIdHex": "aa".repeat(32),
                "conflictSignerDeviceIdHex": "bb".repeat(32),
                "conflictPosition": 3,
                "localHeadHex": "cc".repeat(32),
                "claimedHeadHex": "dd".repeat(32)
            }),
        ),
        (
            METHOD_LEDGER_AUDIT,
            json!({ "workspaceId": "ws_cloud", "scope": "fromGenesis" }),
        ),
        (
            METHOD_LEDGER_COMPARE,
            json!({ "workspaceId": "ws_cloud", "leftPosition": 0, "rightPosition": 2 }),
        ),
    ] {
        let resp = ui.request(req_id(), method, params).await;
        assert_rpc_err(&resp, error_codes::UNAVAILABLE, "unsupported", method);
    }

    // 4. Local workspace attach/detach remains completely unchanged (zero regression).
    let missing_local = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": "lw_missing" }),
        )
        .await;
    assert_rpc_err(
        &missing_local,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "workspace/attach lw_missing",
    );

    let local_attach = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": "lw_p41" }),
        )
        .await;
    assert!(local_attach.get("error").is_none(), "{local_attach}");
    let attached: WorkspaceAttachResult =
        serde_json::from_value(local_attach["result"].clone()).expect("attach result");
    assert_eq!(attached.workspace_id.0, "lw_p41");
    assert!(attached.capabilities.page_replace);
    assert_eq!(attached.capabilities.view_delta, Some(1));
    assert!(attached.capabilities.range_read);

    let local_detach = ui
        .request(
            req_id(),
            METHOD_WORKSPACE_DETACH,
            json!({ "scopeId": attached.scope_id }),
        )
        .await;
    assert!(local_detach.get("error").is_none(), "{local_detach}");
    let detached: WorkspaceDetachResult =
        serde_json::from_value(local_detach["result"].clone()).expect("detach result");
    assert!(detached.detached);

    ui.close().await;
    server.shutdown().await;
    state.shutdown_storage().await;
}
