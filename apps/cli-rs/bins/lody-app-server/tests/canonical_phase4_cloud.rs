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
    pending_notices: std::collections::VecDeque<Value>,
}

impl Pipe {
    async fn connect(path: &std::path::Path) -> Self {
        Self {
            stream: UnixStream::connect(path).await.expect("connect"),
            buf: Vec::with_capacity(8192),
            reassembler: WireFrameReassembler::new(),
            seq: 0,
            ack: 0,
            pending_notices: std::collections::VecDeque::new(),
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

    async fn recv_notice(&mut self) -> Value {
        if let Some(msg) = self.pending_notices.pop_front() {
            return msg;
        }
        self.recv_json().await
    }

    async fn request(&mut self, id: u32, method: &str, params: Value) -> Value {
        let req_id = RequestId::Number(i64::from(id));
        self.send(&JsonRpcRequest::new(req_id, method, Some(params)))
            .await;
        loop {
            let msg = self.recv_json().await;
            if msg.get("method").is_some() {
                self.pending_notices.push_back(msg);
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

struct FakePlaintextCloudBackend {
    profile: lody_core::ServerProfile,
    user_id: lody_ports::UserId,
    visibility: lody_core::WorkspaceVisibilityFacts,
}

impl FakePlaintextCloudBackend {
    fn new(user_id: &str, visibility: lody_core::WorkspaceVisibilityFacts) -> Self {
        use lody_core::{
            BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile,
            WellKnownDiscoveryDoc,
        };
        use lody_ports::{CapabilitySet, PlatformCapability};
        let profile = ServerProfile {
            server_id: ServerId("cloud-test".to_owned()),
            server_origin: "https://api.lody.invalid".to_owned(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-cloud-canon-test".to_owned(),
                control_api_url: "https://api.lody.invalid/api".to_owned(),
                auth_issuer_url: "https://api.lody.invalid".to_owned(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([PlatformCapability::CloudSync]),
                    rpc_secret_v2: false,
                },
            },
            network: BackendNetworkPolicy::default(),
        };
        Self {
            profile,
            user_id: lody_ports::UserId(user_id.to_owned()),
            visibility,
        }
    }
}

#[async_trait::async_trait]
impl lody_core::AuthAndAccessPort for FakePlaintextCloudBackend {
    async fn verify_machine_access(
        &self,
        _check: &lody_ports::MachineAccessCheck,
    ) -> lody_ports::PortResult<lody_ports::MachineAccessDecision> {
        Ok(lody_ports::MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &lody_ports::WorkspaceId,
        _machine_id: &lody_ports::MachineId,
    ) -> lody_ports::PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> lody_ports::PortResult<Option<lody_ports::UserId>> {
        Ok(Some(self.user_id.clone()))
    }

    fn cached_user_id(&self) -> Option<lody_ports::UserId> {
        Some(self.user_id.clone())
    }
}

#[async_trait::async_trait]
impl lody_core::StreamsTokenPort for FakePlaintextCloudBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &lody_ports::WorkspaceId,
    ) -> lody_ports::PortResult<lody_ports::StreamsSyncToken> {
        Err(lody_ports::PortError::capability_unavailable("offline"))
    }
}

#[async_trait::async_trait]
impl lody_core::WorkspaceVisibilityPort for FakePlaintextCloudBackend {
    async fn fetch_workspace_visibility(
        &self,
        _workspace_id: &lody_ports::WorkspaceId,
    ) -> lody_ports::PortResult<lody_core::WorkspaceVisibilityFacts> {
        Ok(self.visibility.clone())
    }
}

impl lody_core::LodyControlBackend for FakePlaintextCloudBackend {
    fn profile(&self) -> &lody_core::ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn lody_core::AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn lody_core::StreamsTokenPort {
        self
    }
    fn workspace_visibility(&self) -> Option<&dyn lody_core::WorkspaceVisibilityPort> {
        Some(self)
    }
}

async fn write_roost_turn(
    roost: &loro_repo_client::RoostHandle,
    owner_b64: &str,
    biz: &str,
    role: &str,
    text: &str,
    user_turn_id: Option<&str>,
    timestamp: &str,
) {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use loro_repo_client::{RoostWriteBatchOpts, loro_repo_types::RoostBatchWrite};

    let mut content = json!({
        "id": biz,
        "role": role,
        "status": "handled",
        "timestamp": timestamp,
        "userId": "cloud-user-1",
        "items": [{ "type": "text", "text": text }],
    });
    if let Some(utid) = user_turn_id {
        content["userTurnId"] = json!(utid);
    }
    let key_b64 =
        STANDARD.encode(serde_json::to_vec(&json!(["message", biz, "primary"])).expect("key json"));
    let envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": biz,
            "segmentId": "primary",
        },
        "content": content,
    });
    roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&envelope).expect("envelope json"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: owner_b64.to_owned(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("write roost turn");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_canonical_default_data_dir_gate_keeps_dot_lody_closed() {
    use lody_client::ClientCommand;
    use lody_ports::{WorkspaceId, WorkspaceSecurityMode};

    for explicit_default in [false, true] {
        let tmp = tempfile::tempdir().expect("tmp");
        let home = tmp.path().to_path_buf();
        let default_cloud = home.join(lody_env::InstallationPlatform::Cloud.data_directory_name());
        fs::create_dir_all(&default_cloud).expect("mkdir .lody");
        let home_s = home.to_string_lossy().into_owned();
        let default_s = default_cloud.to_string_lossy().into_owned();
        let env = HostEnv::from_lookup(|key| match key {
            keys::HOME => Some(home_s.clone()),
            keys::LODY_DATA_DIR if explicit_default => Some(default_s.clone()),
            keys::LODY_PLATFORM => Some("cloud".to_owned()),
            keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
            keys::USER => Some("tester".to_owned()),
            _ => None,
        })
        .expect("env");

        let backend = Arc::new(FakePlaintextCloudBackend::new(
            "cloud-user-1",
            lody_core::WorkspaceVisibilityFacts::default(),
        ));
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids = Arc::new(SequentialIdGenerator::new(1));
        let mut cfg = AppServerAssemblyConfig::new(
            default_cloud.clone(),
            "host-cloud-default-gate".to_owned(),
            None,
            clock,
            ids,
        );
        cfg.initial_agent_subsystem_enabled = false;
        cfg.desktop_host_managed = true;
        cfg.daemon_config.desktop_host_managed = true;
        cfg.daemon_config.host_env = Some(env);
        cfg.daemon_config.enable_local_ipc = false;
        cfg.server_profile = Some(backend.profile.clone());
        cfg.control_backend = Some(backend);

        let state = Box::pin(build_assembled_server_state(cfg))
            .await
            .expect("assemble");
        state
            .ports
            .host_control
            .start_daemon(
                DaemonStartParams {
                    workspace_id: Some(WorkspaceId("ws_cloud_plain".to_owned())),
                    read_only_offline: false,
                    account_id: Some("cloud-user-1".to_owned()),
                },
                1,
            )
            .await
            .expect("start daemon");
        state
            .ports
            .client_port
            .execute(ClientCommand::Workspace {
                action: "pin_security_mode".to_owned(),
                workspace_id: Some(WorkspaceId("ws_cloud_plain".to_owned())),
                payload: serde_json::to_value(&WorkspaceSecurityMode::Plaintext)
                    .expect("plaintext mode"),
            })
            .await
            .expect("pin plaintext");

        let socket = tmp.path().join(format!("gate-{explicit_default}.sock"));
        let server = start_uds_server(&socket, Arc::clone(&state)).expect("uds server");
        let (token, _) = state.tokens.mint_ui_token(
            state.ports.ids.as_ref(),
            state.ports.clock.as_ref(),
            None,
            None,
        );
        let mut ui = Pipe::connect(&socket).await;
        handshake(&mut ui, &token).await;

        let resp = ui
            .request(
                10,
                METHOD_WORKSPACE_ATTACH,
                json!({ "workspaceId": "ws_cloud_plain" }),
            )
            .await;
        assert_rpc_err(
            &resp,
            error_codes::UNAVAILABLE,
            "unsupported",
            if explicit_default {
                "explicit ~/.lody must reject cloud canonical attach"
            } else {
                "omitted LODY_DATA_DIR (~/.lody) must reject cloud canonical attach"
            },
        );

        ui.close().await;
        server.shutdown().await;
        state.shutdown_storage().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_canonical_plaintext_full_lifecycle_live_watch_fence_and_cold_restart() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_app_protocol::next::{
        FieldTarget, InputId, InputKey, NavigationGroupBy, NavigationList, NavigationPart,
        NavigationScope, PageRequest, PointQuery, PointRead, Projection, Push, RangeQuery,
        RangeRead, RangeStart, RangeWindow, Read, Revision, SendMode, SessionId, StopOutcome,
        StopTurn, Submit, Target, TurnId, Watch,
    };
    use lody_app_protocol::{
        METHOD_DRAFT_SAVE, METHOD_INPUT_SUBMIT, METHOD_SESSION_RENAME, METHOD_TURN_STOP,
        METHOD_VIEW_CHANGED,
    };
    use lody_client::ClientCommand;
    use lody_core::{VisibleMachineRecord, WorkspaceVisibilityFacts};
    use lody_engine::LoroEngineHub;
    use lody_ports::{MachineId, WorkspaceId, WorkspaceSecurityMode};
    use loro_repo_client::loro_repo_types::WireValue;
    use loro_repo_client::loro_repo_types::repo_meta::upsert_doc;
    use loro_repo_client::{ClientOptions, NamespaceConfig};

    let tmp = tempfile::tempdir().expect("tmp");
    let home = tmp.path().join("home");
    let data_dir = tmp.path().join("isolated-cloud-data");
    fs::create_dir_all(&home).expect("mkdir home");
    fs::create_dir_all(&data_dir).expect("mkdir isolated data");

    let ws_plain = WorkspaceId("ws_cloud_plain".to_owned());
    let ws_e2ee = WorkspaceId("ws_cloud_e2ee".to_owned());
    let sid_roost = SessionId("s_cloud_roost".to_owned());
    let sid_team = SessionId("s_cloud_team".to_owned());
    let sid_loro = SessionId("s_cloud_loro".to_owned());
    let sid_private_other = SessionId("ps1_secret_other".to_owned());
    let user_turn_1 = "11111111-1111-4111-8111-111111111111";
    let asst_turn_1 = "22222222-2222-4222-8222-222222222222";
    let asst_turn_live = "33333333-3333-4333-8333-333333333333";
    let owner_b64 = STANDARD.encode([0x22u8; 32]);

    let visibility = WorkspaceVisibilityFacts {
        machines: vec![
            VisibleMachineRecord {
                machine_id: "m_remote_a".to_owned(),
                owner_user_id: "cloud-user-1".to_owned(),
                shared_with_team: false,
                updated_at: 100,
            },
            VisibleMachineRecord {
                machine_id: "m_remote_b".to_owned(),
                owner_user_id: "teammate-2".to_owned(),
                shared_with_team: true,
                updated_at: 200,
            },
        ],
        local_projects: Vec::new(),
        session_access: Vec::new(),
    };

    // Seed real SQLite storage before booting the first AppServer instance.
    {
        let hub =
            LoroEngineHub::open_dir(&data_dir, MachineId("m_desktop".to_owned())).expect("hub");
        let seeder = hub.engine().connect_in_process(ClientOptions::default());
        let ns = seeder.namespace(&ws_plain.0, NamespaceConfig::default());
        let wf = |v: Value| -> WireValue { serde_json::from_value(v).expect("wire value") };
        let mut ops = Vec::new();
        let mut add_doc = |doc_id: String, fields: Vec<(&str, Value)>| {
            let map: std::collections::BTreeMap<String, WireValue> = fields
                .into_iter()
                .map(|(k, v)| (k.to_owned(), wf(v)))
                .collect();
            ops.extend(upsert_doc(&doc_id, map, std::iter::empty::<String>()));
        };
        add_doc(
            "machine-m_remote_a".to_owned(),
            vec![
                ("id", json!("m_remote_a")),
                ("ownerUserId", json!("cloud-user-1")),
                ("name", json!("MacBook Pro")),
                ("protocolCapabilities", json!({ "sessionHistory": 5 })),
            ],
        );
        add_doc(
            "machine-m_remote_b".to_owned(),
            vec![
                ("id", json!("m_remote_b")),
                ("ownerUserId", json!("teammate-2")),
                ("sharedWithTeam", json!(true)),
            ],
        );
        add_doc(
            format!("session-{}", sid_roost.0),
            vec![
                ("title", json!("Cloud Roost Chat")),
                ("historyBackend", json!("roost")),
                ("machineId", json!("m_remote_a")),
                ("userId", json!("cloud-user-1")),
                ("updatedAt", json!(1_760_000_003_000i64)),
            ],
        );
        add_doc(
            format!("session-{}", sid_team.0),
            vec![
                ("title", json!("Team Machine Chat")),
                ("historyBackend", json!("roost")),
                ("machineId", json!("m_remote_b")),
                ("userId", json!("teammate-2")),
                ("updatedAt", json!(1_760_000_002_000i64)),
            ],
        );
        // Legacy cloud Loro session (omitted historyBackend).
        add_doc(
            format!("session-{}", sid_loro.0),
            vec![
                ("title", json!("Legacy Cloud Loro")),
                ("machineId", json!("m_remote_a")),
                ("userId", json!("cloud-user-1")),
                ("updatedAt", json!(1_760_000_001_000i64)),
            ],
        );
        // Private session belonging to another user: MUST be fenced out.
        add_doc(
            format!("session-{}", sid_private_other.0),
            vec![
                ("title", json!("Secret Other User")),
                ("historyBackend", json!("roost")),
                ("machineId", json!("m_remote_b")),
                ("userId", json!("other-user")),
                ("isPrivate", json!(true)),
                ("updatedAt", json!(1_760_000_004_000i64)),
            ],
        );
        ns.meta().batch(ops, None).await.expect("seed meta");
        let roost = ns.roost(format!("{}:sh:{}", ws_plain.0, sid_roost.0));
        write_roost_turn(
            &roost,
            &owner_b64,
            user_turn_1,
            "user",
            "hello cloud canonical",
            None,
            "2026-12-31T00:00:01.000Z",
        )
        .await;
        write_roost_turn(
            &roost,
            &owner_b64,
            asst_turn_1,
            "assistant",
            "initial cloud reply",
            Some(user_turn_1),
            "2026-12-31T00:00:02.000Z",
        )
        .await;
        hub.suspend_storage().await.expect("suspend seed hub");
    }

    let make_state = |hub_slot: Option<Arc<LoroEngineHub>>, label: &str| {
        let home_s = home.to_string_lossy().into_owned();
        let data_s = data_dir.to_string_lossy().into_owned();
        let visibility = visibility.clone();
        let data_dir = data_dir.clone();
        let label = label.to_owned();
        async move {
            let env = HostEnv::from_lookup(|key| match key {
                keys::HOME => Some(home_s.clone()),
                keys::LODY_DATA_DIR => Some(data_s.clone()),
                keys::LODY_PLATFORM => Some("cloud".to_owned()),
                keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
                keys::USER => Some("tester".to_owned()),
                _ => None,
            })
            .expect("env");
            let backend = Arc::new(FakePlaintextCloudBackend::new("cloud-user-1", visibility));
            let clock = Arc::new(VirtualClock::new(1_760_000_010_000));
            let ids = Arc::new(SequentialIdGenerator::new(1));
            let mut cfg = AppServerAssemblyConfig::new(data_dir, label, None, clock, ids);
            cfg.initial_agent_subsystem_enabled = false;
            cfg.desktop_host_managed = true;
            cfg.daemon_config.desktop_host_managed = true;
            cfg.daemon_config.use_storage_lease = false;
            cfg.daemon_config.enable_local_ipc = false;
            cfg.daemon_config.host_env = Some(env);
            cfg.daemon_config.in_memory_hub = hub_slot;
            cfg.server_profile = Some(backend.profile.clone());
            cfg.control_backend = Some(backend);
            Box::pin(build_assembled_server_state(cfg))
                .await
                .expect("assemble cloud server")
        }
    };

    // --- Boot 1: live watch, multi-machine navigation, streaming push, receipts, fencing ---
    let hub1 = LoroEngineHub::open_dir(&data_dir, MachineId("m_desktop".to_owned())).expect("hub1");
    let state1 = make_state(Some(Arc::clone(&hub1)), "host-cloud-canon-1").await;
    state1
        .ports
        .host_control
        .start_daemon(
            DaemonStartParams {
                workspace_id: Some(ws_plain.clone()),
                read_only_offline: false,
                account_id: Some("cloud-user-1".to_owned()),
            },
            1,
        )
        .await
        .expect("start daemon");
    state1
        .ports
        .client_port
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_owned(),
            workspace_id: Some(ws_plain.clone()),
            payload: serde_json::to_value(&WorkspaceSecurityMode::Plaintext).expect("plain"),
        })
        .await
        .expect("pin plain");
    state1
        .ports
        .client_port
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_owned(),
            workspace_id: Some(ws_e2ee.clone()),
            payload: serde_json::to_value(&WorkspaceSecurityMode::Encrypted {
                genesis_hash: "a".repeat(64),
            })
            .expect("e2ee"),
        })
        .await
        .expect("pin e2ee");

    let socket1 = tmp.path().join("cloud-canon-1.sock");
    let server1 = start_uds_server(&socket1, Arc::clone(&state1)).expect("uds1");
    let (token1, _) = state1.tokens.mint_ui_token(
        state1.ports.ids.as_ref(),
        state1.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Pipe::connect(&socket1).await;
    handshake(&mut ui, &token1).await;

    // 1. Encrypted cloud workspace is rejected honestly with Unsupported.
    let enc_resp = ui
        .request(
            10,
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": ws_e2ee.0 }),
        )
        .await;
    assert_rpc_err(
        &enc_resp,
        error_codes::UNAVAILABLE,
        "unsupported",
        "encrypted cloud workspace must stay on existing E2EE path",
    );

    // 2. Plaintext cloud workspace attaches with full live capabilities.
    let att_resp = ui
        .request(
            11,
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": ws_plain.0 }),
        )
        .await;
    assert!(att_resp.get("error").is_none(), "{att_resp}");
    let attached: WorkspaceAttachResult =
        serde_json::from_value(att_resp["result"].clone()).expect("attach result");
    assert_eq!(attached.workspace_id, ws_plain);
    assert_eq!(attached.user_id.0, "cloud-user-1");
    assert!(!attached.machine_id.0.trim().is_empty());
    assert!(attached.capabilities.page_replace);
    assert_eq!(attached.capabilities.view_delta, Some(1));
    assert!(attached.capabilities.range_read);
    assert!(attached.capabilities.turn_stop);
    assert!(attached.capabilities.input_submit);
    assert!(attached.capabilities.input_receipt);

    // 3. Query::Navigation lists own Roost, shared team-machine Roost, and legacy Loro,
    //    while excluding another user's private session.
    let nav_list = NavigationList::Active {
        scope: NavigationScope::Team,
        owners: None,
        machines: None,
        projects: None,
        group_by: NavigationGroupBy::Recent,
        zone: "UTC".to_owned(),
        search: None,
    };
    let groups_resp = ui
        .request(
            12,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::Navigation {
                    workspace_id: ws_plain.clone(),
                    list: Box::new(nav_list.clone()),
                    part: Box::new(NavigationPart::Groups {}),
                },
                window: Window {
                    at: Position::Head,
                    rows: 20,
                    bytes: MESSAGE_BYTES,
                },
            }))
            .expect("nav groups read"),
        )
        .await;
    assert!(groups_resp.get("error").is_none(), "{groups_resp}");
    let layout_rev = groups_resp["result"]["page"]["revision"]
        .as_u64()
        .expect("nav layout revision");
    let group_keys: Vec<String> = groups_resp["result"]["page"]["items"]
        .as_array()
        .expect("nav group items")
        .iter()
        .filter_map(|row| row["id"].as_str().map(str::to_owned))
        .collect();
    assert!(
        !group_keys.is_empty(),
        "expected non-empty navigation groups: {groups_resp}"
    );
    let mut nav_ids: Vec<String> = Vec::new();
    for (nav_req_id, group) in (120u32..).zip(group_keys) {
        let roots_resp = ui
            .request(
                nav_req_id,
                METHOD_VIEW_READ,
                serde_json::to_value(Read::Page(PageRequest {
                    query: Query::Navigation {
                        workspace_id: ws_plain.clone(),
                        list: Box::new(nav_list.clone()),
                        part: Box::new(NavigationPart::Roots {
                            group,
                            layout: layout_rev,
                        }),
                    },
                    window: Window {
                        at: Position::Head,
                        rows: 20,
                        bytes: MESSAGE_BYTES,
                    },
                }))
                .expect("nav roots read"),
            )
            .await;
        assert!(roots_resp.get("error").is_none(), "{roots_resp}");
        for row in roots_resp["result"]["page"]["items"]
            .as_array()
            .expect("nav root items")
        {
            if let Some(id) = row["id"].as_str() {
                nav_ids.push(id.to_owned());
            }
        }
    }
    assert!(nav_ids.iter().any(|id| id == &sid_roost.0), "{nav_ids:?}");
    assert!(nav_ids.iter().any(|id| id == &sid_team.0), "{nav_ids:?}");
    assert!(nav_ids.iter().any(|id| id == &sid_loro.0), "{nav_ids:?}");
    assert!(
        !nav_ids.iter().any(|id| id == &sid_private_other.0),
        "private session of another user must be fenced out: {nav_ids:?}"
    );

    // 4. Live view/watch on Query::History(Turns) delivers seeded turns AND pushes live replies.
    let watch_resp = ui
        .request(
            13,
            METHOD_VIEW_WATCH,
            serde_json::to_value(Watch {
                query: Query::History {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    projection: Projection::Turns,
                },
                window: Window::tail(20, MESSAGE_BYTES),
                push: Some(Push {
                    frames: 8,
                    bytes: MESSAGE_BYTES,
                    replace: true,
                }),
                replace: None,
            })
            .expect("history watch"),
        )
        .await;
    assert!(watch_resp.get("error").is_none(), "{watch_resp}");
    let initial_items = watch_resp["result"]["page"]["items"]
        .as_array()
        .expect("initial history items");
    assert_eq!(initial_items.len(), 2, "{watch_resp}");
    assert_eq!(initial_items[0]["id"], user_turn_1);
    assert_eq!(initial_items[1]["id"], asst_turn_1);

    // Write a new live streaming reply into real SQLite Roost and verify view/changed push arrives!
    let live_writer = hub1.engine().connect_in_process(ClientOptions::default());
    let live_ns = live_writer.namespace(&ws_plain.0, NamespaceConfig::default());
    let live_roost = live_ns.roost(format!("{}:sh:{}", ws_plain.0, sid_roost.0));
    write_roost_turn(
        &live_roost,
        &owner_b64,
        asst_turn_live,
        "assistant",
        "live streamed cloud reply",
        Some(user_turn_1),
        "2026-12-31T00:00:03.000Z",
    )
    .await;

    let mut saw_live_push = false;
    for _ in 0..8 {
        let notice = tokio::time::timeout(Duration::from_secs(5), ui.recv_json())
            .await
            .expect("live view/changed push timeout");
        if notice.get("method").and_then(Value::as_str) == Some(METHOD_VIEW_CHANGED)
            && notice.to_string().contains("live streamed cloud reply")
        {
            saw_live_push = true;
            break;
        }
    }
    assert!(
        saw_live_push,
        "plaintext cloud view/watch must push real-time view/changed when a reply lands"
    );

    // Read tail to get the authoritative version of `asst_turn_live` for RangeRead.
    let tail_resp = ui
        .request(
            135,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::History {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    projection: Projection::Turns,
                },
                window: Window::tail(20, MESSAGE_BYTES),
            }))
            .expect("tail read"),
        )
        .await;
    assert!(tail_resp.get("error").is_none(), "{tail_resp}");
    let live_version = tail_resp["result"]["page"]["items"]
        .as_array()
        .expect("tail items")
        .iter()
        .find(|row| row["id"] == asst_turn_live)
        .and_then(|row| row["version"].as_u64())
        .expect("live turn version") as u32;

    // 5. Range read (Blocks), SessionFacts, TurnOrder, and InputReceipt work on plaintext cloud.
    let range_resp = ui
        .request(
            14,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Range(RangeRead {
                query: RangeQuery {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    id: TurnId(asst_turn_live.to_owned()),
                    version: Revision(live_version),
                    field: FieldTarget::Blocks,
                },
                range: RangeWindow {
                    start: RangeStart::Offset(0),
                    bytes: MESSAGE_BYTES,
                    rows: Some(16),
                },
            }))
            .expect("range read"),
        )
        .await;
    assert!(range_resp.get("error").is_none(), "{range_resp}");

    // Seed a rich Roost turn with permissionRequest, tool details, image_group (2 distinct IDs),
    // all 5 tokenUsage counters, singular fileDiff, and agent author; verify full wire parity over UDS.
    let rich_asst_id = "cloud-asst-rich-parity";
    let rich_entry = json!({
        "id": rich_asst_id,
        "role": "assistant",
        "userTurnId": user_turn_1,
        "timestamp": "2026-12-31T00:00:05.000Z",
        "finished": false,
        "status": "processing",
        "author": {
            "v": 1,
            "kind": "agent",
            "sessionId": "s-parent-cloud",
            "turnId": user_turn_1,
            "name": "Cloud Reviewer"
        },
        "modelInfo": { "modelId": "claude-opus-4-6", "name": "Claude Opus 4.6" },
        "tokenUsage": {
            "inputTokens": 400,
            "outputTokens": 120,
            "cacheReadInputTokens": 300,
            "cacheCreationInputTokens": 50,
            "reasoningOutputTokens": 60
        },
        "fileDiff": [{ "filePath": "src/cloud.rs", "add": 8, "del": 2, "status": "modified" }],
        "items": [
            {
                "type": "tool_call",
                "toolCallId": "tc-cloud-perm",
                "title": "Run cloud check",
                "kind": "execute",
                "status": "pending",
                "rawInput": { "command": "cargo check" },
                "rawOutput": { "stdout": "ok" },
                "locations": [{ "path": "src/cloud.rs", "line": 10 }],
                "content": [{ "type": "terminal_command", "command": "cargo", "args": ["check"] }],
                "permissionRequest": {
                    "requestId": "req-cloud-approve-1",
                    "options": [{ "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" }]
                }
            },
            {
                "type": "image_group",
                "images": [
                    { "imageId": "cloud-img-1", "fileName": "a.png", "mimeType": "image/png", "sizeBytes": 100 },
                    { "imageId": "cloud-img-2", "fileName": "b.png", "mimeType": "image/png", "sizeBytes": 200 }
                ]
            },
            { "type": "text", "text": "Cloud rich turn ready", "messagePhase": "final_answer" }
        ]
    });
    let rich_key_b64 = base64::engine::general_purpose::STANDARD.encode(
        serde_json::to_vec(&json!(["message", rich_asst_id, "primary"])).expect("rich key json"),
    );
    let rich_envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": rich_asst_id,
            "segmentId": "primary",
        },
        "content": rich_entry
    });
    live_roost
        .write_batch(
            vec![
                loro_repo_client::loro_repo_types::RoostBatchWrite::CreateOnce {
                    key_b64: rich_key_b64.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&rich_envelope).expect("rich envelope"),
                },
                loro_repo_client::loro_repo_types::RoostBatchWrite::SealOnce {
                    key_b64: rich_key_b64,
                    expected_next_seq: 1,
                },
            ],
            loro_repo_client::RoostWriteBatchOpts {
                owner_b64: owner_b64.clone(),
                ..loro_repo_client::RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("write rich parity roost turn");
    let rich_tail = ui
        .request(
            141,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::History {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    projection: Projection::Turns,
                },
                window: Window {
                    at: Position::Tail,
                    rows: 10,
                    bytes: MESSAGE_BYTES,
                },
            }))
            .expect("rich tail read"),
        )
        .await;
    assert!(rich_tail.get("error").is_none(), "{rich_tail}");
    let rich_row = rich_tail["result"]["page"]["items"]
        .as_array()
        .expect("rich items")
        .iter()
        .find(|row| row["id"] == rich_asst_id)
        .expect("rich row present");
    assert_eq!(rich_row["detail"]["hasPendingPermission"], json!(true));
    assert_eq!(rich_row["detail"]["cacheReadInputTokens"], json!(300));
    assert_eq!(rich_row["detail"]["cacheCreationInputTokens"], json!(50));
    assert_eq!(rich_row["detail"]["reasoningOutputTokens"], json!(60));
    assert_eq!(rich_row["detail"]["authorKind"], json!("agent"));
    assert_eq!(rich_row["detail"]["hasTurnMetadata"], json!(true));
    assert_eq!(rich_row["detail"]["fileDiffCount"], json!(1));
    let rich_ver = rich_row["version"].as_u64().expect("rich version") as u32;

    let rich_blocks_resp = ui
        .request(
            142,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Range(RangeRead {
                query: RangeQuery {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    id: TurnId(rich_asst_id.to_owned()),
                    version: Revision(rich_ver),
                    field: FieldTarget::Blocks,
                },
                range: RangeWindow {
                    start: RangeStart::Offset(0),
                    bytes: MESSAGE_BYTES,
                    rows: Some(16),
                },
            }))
            .expect("rich blocks read"),
        )
        .await;
    assert!(
        rich_blocks_resp.get("error").is_none(),
        "{rich_blocks_resp}"
    );
    let rich_blocks: Vec<Value> = serde_json::from_str(
        rich_blocks_resp["result"]["data"]
            .as_str()
            .expect("blocks data"),
    )
    .expect("valid blocks json");
    assert_eq!(
        rich_blocks[0]["permissionRequest"]["requestId"],
        json!("req-cloud-approve-1")
    );
    assert_eq!(rich_blocks[0]["rawInput"]["command"], json!("cargo check"));
    assert_eq!(
        rich_blocks[0]["locations"][0]["path"],
        json!("src/cloud.rs")
    );
    assert_eq!(rich_blocks[1]["kind"], json!("image_group"));
    assert_eq!(rich_blocks[1]["images"][0]["imageId"], json!("cloud-img-1"));
    assert_eq!(rich_blocks[1]["images"][1]["imageId"], json!("cloud-img-2"));

    let rich_meta_resp = ui
        .request(
            143,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Range(RangeRead {
                query: RangeQuery {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    id: TurnId(rich_asst_id.to_owned()),
                    version: Revision(rich_ver),
                    field: FieldTarget::UserInput,
                },
                range: RangeWindow {
                    start: RangeStart::Offset(0),
                    bytes: MESSAGE_BYTES,
                    rows: None,
                },
            }))
            .expect("rich meta read"),
        )
        .await;
    assert!(rich_meta_resp.get("error").is_none(), "{rich_meta_resp}");
    let rich_meta: Value = serde_json::from_str(
        rich_meta_resp["result"]["data"]
            .as_str()
            .expect("meta data"),
    )
    .expect("valid meta json");
    assert_eq!(rich_meta["author"]["kind"], json!("agent"));
    assert_eq!(rich_meta["author"]["name"], json!("Cloud Reviewer"));

    let rich_diffs_resp = ui
        .request(
            144,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Range(RangeRead {
                query: RangeQuery {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    id: TurnId(rich_asst_id.to_owned()),
                    version: Revision(rich_ver),
                    field: FieldTarget::FileDiffs,
                },
                range: RangeWindow {
                    start: RangeStart::Offset(0),
                    bytes: MESSAGE_BYTES,
                    rows: None,
                },
            }))
            .expect("rich diffs read"),
        )
        .await;
    assert!(rich_diffs_resp.get("error").is_none(), "{rich_diffs_resp}");
    let rich_diffs: Vec<Value> = serde_json::from_str(
        rich_diffs_resp["result"]["data"]
            .as_str()
            .expect("diffs data"),
    )
    .expect("valid diffs json");
    assert_eq!(rich_diffs[0]["filePath"], json!("src/cloud.rs"));
    assert_eq!(rich_diffs[0]["add"], json!(8));
    assert_eq!(rich_diffs[0]["del"], json!(2));

    let facts_resp = ui
        .request(
            15,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Point(PointRead {
                query: PointQuery::SessionFacts {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                },
            }))
            .expect("facts read"),
        )
        .await;
    assert!(facts_resp.get("error").is_none(), "{facts_resp}");

    let order_resp = ui
        .request(
            16,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Point(PointRead {
                query: PointQuery::TurnOrder {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    left: TurnId(user_turn_1.to_owned()),
                    right: TurnId(asst_turn_live.to_owned()),
                },
            }))
            .expect("order read"),
        )
        .await;
    // Cold-opening the cloud session must NOT eagerly build the MC index;
    // TurnOrder returns Busy (retryable) until the index is caught up.
    assert_rpc_err(
        &order_resp,
        error_codes::BUSY,
        "busy",
        "cold cloud session must not eagerly trigger MC index catch-up",
    );

    let receipt_found = ui
        .request(
            17,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Point(PointRead {
                query: PointQuery::InputReceipt(InputKey {
                    target: Target {
                        workspace_id: ws_plain.clone(),
                        session_id: sid_roost.clone(),
                        machine_id: MachineId("m_remote_a".to_owned()),
                    },
                    input_id: InputId(user_turn_1.to_owned()),
                }),
            }))
            .expect("receipt found"),
        )
        .await;
    assert!(receipt_found.get("error").is_none(), "{receipt_found}");
    assert_eq!(receipt_found["result"]["result"], json!("accepted"));

    let receipt_missing = ui
        .request(
            18,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Point(PointRead {
                query: PointQuery::InputReceipt(InputKey {
                    target: Target {
                        workspace_id: ws_plain.clone(),
                        session_id: sid_roost.clone(),
                        machine_id: MachineId("m_remote_a".to_owned()),
                    },
                    input_id: InputId("99999999-9999-4999-8999-999999999999".to_owned()),
                }),
            }))
            .expect("receipt missing"),
        )
        .await;
    assert!(receipt_missing.get("error").is_none(), "{receipt_missing}");
    assert_eq!(receipt_missing["result"]["result"], json!("unknown"));

    // Cross-machine fence: a mismatched target machine_id must be rejected instead of
    // silently routing to the session's authoritative remote machine.
    let receipt_wrong_machine = ui
        .request(
            185,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Point(PointRead {
                query: PointQuery::InputReceipt(InputKey {
                    target: Target {
                        workspace_id: ws_plain.clone(),
                        session_id: sid_roost.clone(),
                        machine_id: MachineId("m_remote_b".to_owned()),
                    },
                    input_id: InputId(user_turn_1.to_owned()),
                }),
            }))
            .expect("receipt wrong machine"),
        )
        .await;
    assert_rpc_err(
        &receipt_wrong_machine,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "mismatched machine_id must be rejected on plaintext cloud inputReceipt",
    );

    // 6. Legacy cloud Loro session history returns honest Unsupported (keeps LoroDoc reader).
    let loro_hist_resp = ui
        .request(
            19,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::History {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_loro.clone(),
                    projection: Projection::Turns,
                },
                window: Window::tail(20, MESSAGE_BYTES),
            }))
            .expect("loro hist read"),
        )
        .await;
    assert_rpc_err(
        &loro_hist_resp,
        error_codes::UNAVAILABLE,
        "unsupported",
        "legacy cloud Loro session history should stay on LoroDoc reader",
    );

    // 7. turn/stop on non-active turn returns Stale (full auth + write check + meta CAS).
    let stop_resp = ui
        .request(
            20,
            METHOD_TURN_STOP,
            serde_json::to_value(StopTurn {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                expected_turn_id: TurnId(user_turn_1.to_owned()),
            })
            .expect("stop"),
        )
        .await;
    assert!(stop_resp.get("error").is_none(), "{stop_resp}");
    assert_eq!(
        stop_resp["result"]["result"],
        serde_json::to_value(StopOutcome::Stale).expect("stale")
    );

    let stop_wrong_machine = ui
        .request(
            205,
            METHOD_TURN_STOP,
            serde_json::to_value(StopTurn {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    machine_id: MachineId("m_desktop".to_owned()),
                },
                expected_turn_id: TurnId(user_turn_1.to_owned()),
            })
            .expect("stop wrong machine"),
        )
        .await;
    assert_rpc_err(
        &stop_wrong_machine,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "mismatched machine_id must be rejected on plaintext cloud turn/stop",
    );

    // 7b. input/submit interruptAndSend validates expected_turn_id and target machine,
    //     and passes the unsupported + capability gates (offline fake has no remote Streams,
    //     so `connected_write_context` fails closed with Unauthorized rather than Unsupported).
    let interrupt_stale = ui
        .request(
            206,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                input_id: InputId("45454545-4545-4545-8545-454545454545".to_owned()),
                text: "interrupt stale".to_owned(),
                prompt: None,
                mode: SendMode::InterruptAndSend {
                    expected_turn_id: TurnId(user_turn_1.to_owned()),
                },
                attachments: Vec::new(),
                quotes: Vec::new(),
                run_config: None,
                create_session: None,
            })
            .expect("interrupt stale"),
        )
        .await;
    assert_rpc_err(
        &interrupt_stale,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "offline fake backend must pass unsupported/capability gates and fail closed at connected_write_context",
    );

    let interrupt_wrong_machine = ui
        .request(
            207,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    machine_id: MachineId("m_remote_b".to_owned()),
                },
                input_id: InputId("46464646-4646-4646-8646-464646464646".to_owned()),
                text: "interrupt wrong machine".to_owned(),
                prompt: None,
                mode: SendMode::InterruptAndSend {
                    expected_turn_id: TurnId(user_turn_1.to_owned()),
                },
                attachments: Vec::new(),
                quotes: Vec::new(),
                run_config: None,
                create_session: None,
            })
            .expect("interrupt wrong machine"),
        )
        .await;
    assert_rpc_err(
        &interrupt_wrong_machine,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "mismatched machine_id must be rejected on plaintext cloud interruptAndSend",
    );

    // 7c. Queue submit and queue/{move,withdraw,promote,edit} pass the unsupported gate
    //     on plaintext cloud Roost sessions and reject wrong machine_id with Unauthorized.
    for (q_id, q_method, q_params) in [
        (
            210,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                input_id: InputId("44444444-4444-4444-8444-444444444444".to_owned()),
                text: "queued item".to_owned(),
                prompt: None,
                mode: SendMode::Queue {},
                attachments: Vec::new(),
                quotes: Vec::new(),
                run_config: None,
                create_session: None,
            })
            .expect("queue submit"),
        ),
        (
            211,
            lody_app_protocol::METHOD_QUEUE_MOVE,
            json!({
                "target": { "workspaceId": ws_plain.0, "sessionId": sid_roost.0, "machineId": "m_remote_a" },
                "queueItemId": "q-1",
                "inputId": "44444444-4444-4444-8444-444444444444",
            }),
        ),
        (
            212,
            lody_app_protocol::METHOD_QUEUE_WITHDRAW,
            json!({
                "target": { "workspaceId": ws_plain.0, "sessionId": sid_roost.0, "machineId": "m_remote_a" },
                "queueItemId": "q-1",
                "inputId": "44444444-4444-4444-8444-444444444444",
            }),
        ),
        (
            213,
            lody_app_protocol::METHOD_QUEUE_PROMOTE,
            json!({
                "target": { "workspaceId": ws_plain.0, "sessionId": sid_roost.0, "machineId": "m_remote_a" },
                "queueItemId": "q-1",
                "inputId": "44444444-4444-4444-8444-444444444444",
            }),
        ),
        (
            214,
            lody_app_protocol::METHOD_QUEUE_EDIT,
            json!({
                "target": { "workspaceId": ws_plain.0, "sessionId": sid_roost.0, "machineId": "m_remote_a" },
                "queueItemId": "q-1",
                "inputId": "44444444-4444-4444-8444-444444444444",
                "action": "start",
            }),
        ),
    ] {
        let resp = ui.request(q_id, q_method, q_params).await;
        assert_rpc_err(&resp, error_codes::UNAUTHORIZED, "unauthorized", q_method);
    }

    // 7d. Attachment staging works on plaintext cloud Roost sessions without local
    //     agent runtime, scoped to the session's remote machineId; submit returns
    //     Unsupported honestly when no cloud attachment uploader is configured.
    let att_input_id = "55555555-5555-4555-8555-555555555555";
    let att_bytes = b"hello";
    let begin_resp = ui
        .request(
            220,
            lody_app_protocol::METHOD_ATTACHMENT_STAGE,
            json!({
                "op": "begin",
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "inputId": att_input_id,
                "text": "",
                "mode": "send",
                "attachments": [{
                    "kind": "file",
                    "fileName": "hello.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": att_bytes.len(),
                }],
            }),
        )
        .await;
    assert_eq!(
        begin_resp.get("result").and_then(|r| r.get("ready")),
        Some(&json!(false)),
        "begin response: {begin_resp}"
    );
    let chunk_resp = ui
        .request(
            221,
            lody_app_protocol::METHOD_ATTACHMENT_STAGE,
            json!({
                "op": "chunk",
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "inputId": att_input_id,
                "index": 0,
                "offset": 0,
                "base64": base64::engine::general_purpose::STANDARD.encode(att_bytes),
            }),
        )
        .await;
    assert_eq!(
        chunk_resp.get("result").and_then(|r| r.get("ready")),
        Some(&json!(true)),
        "chunk response: {chunk_resp}"
    );
    let submit_att_resp = ui
        .request(
            222,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                input_id: InputId(att_input_id.to_owned()),
                text: String::new(),
                prompt: None,
                mode: SendMode::Send {},
                attachments: vec![lody_app_protocol::next::Attachment {
                    kind: lody_app_protocol::next::AttachmentKind::File,
                    file_name: "hello.txt".to_owned(),
                    mime_type: "text/plain".to_owned(),
                    size_bytes: att_bytes.len() as u64,
                }],
                quotes: Vec::new(),
                run_config: None,
                create_session: None,
            })
            .expect("attachment submit"),
        )
        .await;
    assert_rpc_err(
        &submit_att_resp,
        error_codes::UNAVAILABLE,
        "unsupported",
        "attachment submit without cloud uploader",
    );
    let cancel_att_resp = ui
        .request(
            223,
            lody_app_protocol::METHOD_ATTACHMENT_CANCEL,
            json!({
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "inputId": att_input_id,
            }),
        )
        .await;
    assert_eq!(
        cancel_att_resp
            .get("result")
            .and_then(|r| r.get("canceled")),
        Some(&json!(true)),
        "cancel response: {cancel_att_resp}"
    );

    // 8. Unsupported Round-1 cloud queries & mutations fail honestly with Unsupported (-32005).
    for (id, method, params) in [
        (
            21,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::Schedules {
                    workspace_id: ws_plain.clone(),
                },
                window: Window {
                    at: Position::Head,
                    rows: 10,
                    bytes: MESSAGE_BYTES,
                },
            }))
            .expect("schedules"),
        ),
        (
            23,
            METHOD_SESSION_RENAME,
            json!({
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "title": "New Title",
            }),
        ),
        (
            24,
            METHOD_DRAFT_SAVE,
            json!({
                "target": {
                    "workspaceId": ws_plain.0,
                    "sessionId": sid_roost.0,
                    "machineId": attached.machine_id.0,
                },
                "draftId": "d-1",
                "text": "hello draft",
            }),
        ),
    ] {
        let resp = ui.request(id, method, params).await;
        assert_rpc_err(&resp, error_codes::UNAVAILABLE, "unsupported", method);
    }

    // 8b. Plaintext cloud `session/upsertTurn` writes outgoing colleague direct-request
    // user + card turns idempotently (zero duplicates on retry) and persists across cold restart.
    let collab_user_id = "bot_collab_request_user:req_cloud_1";
    let collab_card_id = "bot_collab_request:req_cloud_1";
    let collab_user_turn = json!({
        "id": collab_user_id,
        "role": "user",
        "userId": "cloud-user-1",
        "author": { "v": 1, "kind": "human", "userId": "cloud-user-1", "name": "Cloud User" },
        "status": "handled",
        "timestamp": "2027-01-01T00:01:00.000Z",
        "fileDiff": [],
        "items": [{
            "type": "text",
            "text": "@Bob check cloud deploy",
            "spans": [{ "kind": "bot", "start": 0, "end": 4, "botId": "bot-bob", "label": "Bob" }]
        }]
    });
    let collab_card_turn = json!({
        "id": collab_card_id,
        "role": "assistant",
        "timestamp": "2027-01-01T00:01:00.001Z",
        "fileDiff": [],
        "items": [{
            "type": "system_notice",
            "name": "bot_collab_request",
            "meta": {
                "requestId": "req_cloud_1",
                "direction": "outgoing",
                "toBotId": "bot-bob",
                "toBotName": "Bob",
                "toOwnerUserId": "cloud-user-2",
                "prompt": "check cloud deploy",
                "createdAt": 1_767_225_660_000_u64
            }
        }]
    });
    let upsert_u1 = ui
        .request(
            25,
            lody_app_protocol::METHOD_SESSION_UPSERT_TURN,
            json!({
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "turn": collab_user_turn,
            }),
        )
        .await;
    assert_eq!(
        upsert_u1["result"],
        json!({
            "sessionId": sid_roost.0,
            "turnId": collab_user_id,
            "matched": true,
            "created": true,
        }),
        "cloud upsert user turn: {upsert_u1}"
    );
    let upsert_c1 = ui
        .request(
            26,
            lody_app_protocol::METHOD_SESSION_UPSERT_TURN,
            json!({
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "turn": collab_card_turn,
            }),
        )
        .await;
    assert_eq!(
        upsert_c1["result"],
        json!({
            "sessionId": sid_roost.0,
            "turnId": collab_card_id,
            "matched": true,
            "created": true,
        }),
        "cloud upsert card turn: {upsert_c1}"
    );
    // Repeat both turns: idempotent no-op, zero duplicates.
    let upsert_c1_dup = ui
        .request(
            27,
            lody_app_protocol::METHOD_SESSION_UPSERT_TURN,
            json!({
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "turn": collab_card_turn,
            }),
        )
        .await;
    assert_eq!(
        upsert_c1_dup["result"],
        json!({
            "sessionId": sid_roost.0,
            "turnId": collab_card_id,
            "matched": true,
            "created": false,
        }),
        "cloud upsert card repeat: {upsert_c1_dup}"
    );
    // Forged userId must fail with unauthorized.
    let mut forged_collab_user = collab_user_turn.clone();
    forged_collab_user["userId"] = json!("cloud-user-other");
    let forged_resp = ui
        .request(
            28,
            lody_app_protocol::METHOD_SESSION_UPSERT_TURN,
            json!({
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "turn": forged_collab_user,
            }),
        )
        .await;
    assert_rpc_err(
        &forged_resp,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "cloud forged userId upsertTurn",
    );

    ui.close().await;
    server1.shutdown().await;
    state1.shutdown_storage().await;
    drop(live_writer);
    hub1.suspend_storage().await.expect("suspend hub1");

    // --- Boot 2: cold restart from disk confirms all 4 turns persist ---
    let state2 = make_state(None, "host-cloud-canon-2").await;
    state2
        .ports
        .host_control
        .start_daemon(
            DaemonStartParams {
                workspace_id: Some(ws_plain.clone()),
                read_only_offline: false,
                account_id: Some("cloud-user-1".to_owned()),
            },
            1,
        )
        .await
        .expect("start daemon 2");
    state2
        .ports
        .client_port
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_owned(),
            workspace_id: Some(ws_plain.clone()),
            payload: serde_json::to_value(&WorkspaceSecurityMode::Plaintext).expect("plain 2"),
        })
        .await
        .expect("pin plain 2");

    let socket2 = tmp.path().join("cloud-canon-2.sock");
    let server2 = start_uds_server(&socket2, Arc::clone(&state2)).expect("uds2");
    let (token2, _) = state2.tokens.mint_ui_token(
        state2.ports.ids.as_ref(),
        state2.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui2 = Pipe::connect(&socket2).await;
    handshake(&mut ui2, &token2).await;

    let att2 = ui2
        .request(
            30,
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": ws_plain.0 }),
        )
        .await;
    assert!(att2.get("error").is_none(), "{att2}");

    let hist2 = ui2
        .request(
            31,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::History {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    projection: Projection::Turns,
                },
                window: Window::tail(20, MESSAGE_BYTES),
            }))
            .expect("cold hist read"),
        )
        .await;
    assert!(hist2.get("error").is_none(), "{hist2}");
    let items2 = hist2["result"]["page"]["items"]
        .as_array()
        .expect("cold history items");
    assert_eq!(items2.len(), 6, "{hist2}");
    assert_eq!(items2[0]["id"], user_turn_1);
    assert_eq!(items2[1]["id"], asst_turn_1);
    assert_eq!(items2[2]["id"], asst_turn_live);
    assert_eq!(items2[3]["id"], rich_asst_id);
    assert_eq!(items2[3]["detail"]["hasPendingPermission"], json!(true));
    assert_eq!(items2[3]["detail"]["cacheReadInputTokens"], json!(300));
    assert_eq!(items2[3]["detail"]["authorKind"], json!("agent"));
    assert_eq!(items2[4]["id"], collab_user_id);
    assert_eq!(items2[5]["id"], collab_card_id);
    assert_eq!(items2[5]["detail"]["role"], json!("assistant"));
    assert_eq!(items2[5]["detail"]["itemCount"], json!(1));

    // Re-upserting after cold restart must still be an idempotent no-op with 0 duplicates.
    let upsert_after_restart = ui2
        .request(
            32,
            lody_app_protocol::METHOD_SESSION_UPSERT_TURN,
            json!({
                "workspaceId": ws_plain.0,
                "sessionId": sid_roost.0,
                "turn": collab_card_turn,
            }),
        )
        .await;
    assert_eq!(
        upsert_after_restart["result"],
        json!({
            "sessionId": sid_roost.0,
            "turnId": collab_card_id,
            "matched": true,
            "created": false,
        }),
        "post-restart idempotent upsertTurn: {upsert_after_restart}"
    );
    let hist3 = ui2
        .request(
            33,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::History {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_roost.clone(),
                    projection: Projection::Turns,
                },
                window: Window::tail(20, MESSAGE_BYTES),
            }))
            .expect("cold hist read 2"),
        )
        .await;
    assert_eq!(
        hist3["result"]["page"]["items"]
            .as_array()
            .expect("cold history items 2")
            .len(),
        6,
        "{hist3}"
    );

    ui2.close().await;
    server2.shutdown().await;
    state2.shutdown_storage().await;
}

struct MockCloudRemoteMachineRpc {
    pending: parking_lot::Mutex<std::collections::HashMap<String, Vec<Value>>>,
    recorded_replies: parking_lot::Mutex<Vec<(String, String, Value)>>,
    recorded_holds: parking_lot::Mutex<Vec<(String, Value)>>,
    recorded_dispatches: parking_lot::Mutex<Vec<(String, Value)>>,
    force_reject_request_id: parking_lot::Mutex<Option<String>>,
    force_unsupported_hold: std::sync::atomic::AtomicBool,
}

impl MockCloudRemoteMachineRpc {
    fn new() -> Self {
        Self {
            pending: parking_lot::Mutex::default(),
            recorded_replies: parking_lot::Mutex::default(),
            recorded_holds: parking_lot::Mutex::default(),
            recorded_dispatches: parking_lot::Mutex::default(),
            force_reject_request_id: parking_lot::Mutex::default(),
            force_unsupported_hold: std::sync::atomic::AtomicBool::new(false),
        }
    }

    fn set_pending(&self, session_id: &str, items: Vec<Value>) {
        self.pending.lock().insert(session_id.to_owned(), items);
    }
}

#[async_trait::async_trait]
impl lody_client::RemoteMachineRpcPort for MockCloudRemoteMachineRpc {
    async fn send_feature_rpc(
        &self,
        _workspace_id: &lody_ports::WorkspaceId,
        machine_id: &lody_ports::MachineId,
        _request_id: &str,
        method: &str,
        params: Value,
        _expected_responder_device_id: Option<String>,
    ) -> lody_ports::PortResult<lody_client::RemoteFeatureRpcReply> {
        match method {
            "session/list-interactions" => {
                let sid = params["sessionId"].as_str().unwrap_or_default().to_owned();
                let list = self.pending.lock().get(&sid).cloned().unwrap_or_default();
                Ok(lody_client::RemoteFeatureRpcReply {
                    result: json!({
                        "type": "session/list-interactions_response",
                        "sessionId": sid,
                        "pending": list,
                    }),
                    responder_device_id: machine_id.0.clone(),
                })
            }
            "session/respond-interaction" => {
                // Real machines accept exactly `{ sessionId, reply }`.
                assert_eq!(
                    params.as_object().map(serde_json::Map::len),
                    Some(2),
                    "unexpected approval params: {params}"
                );
                let reply = &params["reply"];
                let sid = params["sessionId"].as_str().unwrap_or_default().to_owned();
                let response_id = reply["responseId"].as_str().unwrap_or_default().to_owned();
                let interaction_id = reply["interactionId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let request_id = reply["requestId"].as_str().unwrap_or_default().to_owned();
                self.recorded_replies.lock().push((
                    machine_id.0.clone(),
                    method.to_owned(),
                    params.clone(),
                ));
                if self.force_reject_request_id.lock().as_deref() == Some(request_id.as_str()) {
                    return Ok(lody_client::RemoteFeatureRpcReply {
                        result: json!({
                            "type": "session/respond-interaction_response",
                            "sessionId": sid,
                            "responseId": response_id,
                            "disposition": "rejected",
                        }),
                        responder_device_id: machine_id.0.clone(),
                    });
                }
                let mut map = self.pending.lock();
                let list = map.entry(sid.clone()).or_default();
                let before = list.len();
                list.retain(|item| {
                    item["interactionId"].as_str() != Some(interaction_id.as_str())
                        || item["toolCall"]["permissionRequest"]["requestId"].as_str()
                            != Some(request_id.as_str())
                });
                let disposition = if list.len() < before {
                    "accepted"
                } else {
                    "stale"
                };
                Ok(lody_client::RemoteFeatureRpcReply {
                    result: json!({
                        "type": "session/respond-interaction_response",
                        "sessionId": sid,
                        "responseId": response_id,
                        "disposition": disposition,
                    }),
                    responder_device_id: machine_id.0.clone(),
                })
            }
            "session/hold-interaction" => {
                // Real machines accept exactly `{ sessionId, hold }`.
                assert_eq!(
                    params.as_object().map(serde_json::Map::len),
                    Some(2),
                    "unexpected hold params: {params}"
                );
                if self
                    .force_unsupported_hold
                    .load(std::sync::atomic::Ordering::SeqCst)
                {
                    return Err(lody_ports::PortError::new(
                        lody_ports::PortErrorKind::CapabilityUnavailable,
                        "unsupported_method",
                    ));
                }
                let hold = &params["hold"];
                let sid = params["sessionId"].as_str().unwrap_or_default().to_owned();
                let interaction_id = hold["interactionId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let turn_id = hold["turnId"].as_str().unwrap_or_default().to_owned();
                let request_id = hold["requestId"].as_str().unwrap_or_default().to_owned();
                self.recorded_holds
                    .lock()
                    .push((machine_id.0.clone(), params.clone()));
                let found = self.pending.lock().get(&sid).is_some_and(|list| {
                    list.iter().any(|item| {
                        item["interactionId"].as_str() == Some(interaction_id.as_str())
                            && item["turnId"].as_str() == Some(turn_id.as_str())
                            && item["toolCall"]["permissionRequest"]["requestId"].as_str()
                                == Some(request_id.as_str())
                    })
                });
                Ok(lody_client::RemoteFeatureRpcReply {
                    result: json!({
                        "type": "session/hold-interaction_response",
                        "sessionId": sid,
                        "interactionId": interaction_id,
                        "disposition": if found { "held" } else { "stale" },
                    }),
                    responder_device_id: machine_id.0.clone(),
                })
            }
            "session/dispatch-turn" => {
                self.recorded_dispatches
                    .lock()
                    .push((machine_id.0.clone(), params));
                Ok(lody_client::RemoteFeatureRpcReply {
                    result: json!({ "ok": true, "accepted": true }),
                    responder_device_id: machine_id.0.clone(),
                })
            }
            _ => Err(lody_ports::PortError::new(
                lody_ports::PortErrorKind::CapabilityUnavailable,
                format!("unsupported mock rpc {method}"),
            )),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cloud_canonical_interactions_and_create_session_first_message_over_uds() {
    use lody_app_protocol::commands::{
        CreateSessionParams, CreateSessionSource, InteractionAnswer, InteractionHoldOutcome,
        InteractionHoldParams, InteractionHoldResult, InteractionRespondOutcome,
        InteractionRespondParams, InteractionRespondResult, TurnRunConfig,
    };
    use lody_app_protocol::next::{
        InputId, InputKey, NavigationGroupBy, NavigationList, NavigationPart, NavigationScope,
        PageRequest, PointQuery, PointRead, Projection, Push, Read, SendMode, SessionId, Submit,
        Target, Watch,
    };
    use lody_app_protocol::{
        METHOD_INPUT_SUBMIT, METHOD_INTERACTION_HOLD, METHOD_INTERACTION_RESPOND,
        METHOD_VIEW_CHANGED,
    };
    use lody_client::ClientCommand;
    use lody_core::{VisibleMachineRecord, WorkspaceVisibilityFacts};
    use lody_engine::LoroEngineHub;
    use lody_ports::{LocalProjectId, MachineId, WorkspaceId, WorkspaceSecurityMode};
    use loro_repo_client::loro_repo_types::repo_meta::upsert_doc;
    use loro_repo_client::loro_repo_types::{FlockKey, FlockOp, WireValue};
    use loro_repo_client::{ClientOptions, NamespaceConfig};

    let tmp = tempfile::tempdir().expect("tmp");
    let home = tmp.path().join("home");
    let data_dir = tmp.path().join("isolated-cloud-2ab");
    fs::create_dir_all(&home).expect("mkdir home");
    fs::create_dir_all(&data_dir).expect("mkdir data");

    let ws_plain = WorkspaceId("ws_cloud_2ab".to_owned());
    let sid_existing = SessionId("10000000-0000-4000-8000-000000000001".to_owned());
    let sid_loro = SessionId("10000000-0000-4000-8000-000000000002".to_owned());

    let visibility = WorkspaceVisibilityFacts {
        machines: vec![
            VisibleMachineRecord {
                machine_id: "m_remote_a".to_owned(),
                owner_user_id: "cloud-user-1".to_owned(),
                shared_with_team: false,
                updated_at: 100,
            },
            VisibleMachineRecord {
                machine_id: "m_remote_loro".to_owned(),
                owner_user_id: "cloud-user-1".to_owned(),
                shared_with_team: false,
                updated_at: 100,
            },
            VisibleMachineRecord {
                machine_id: "m_teammate".to_owned(),
                owner_user_id: "teammate-2".to_owned(),
                shared_with_team: true,
                updated_at: 200,
            },
        ],
        local_projects: Vec::new(),
        session_access: Vec::new(),
    };

    // Seed Meta + Machine Flocks into real SQLite.
    {
        let hub =
            LoroEngineHub::open_dir(&data_dir, MachineId("m_desktop".to_owned())).expect("hub");
        let seeder = hub.engine().connect_in_process(ClientOptions::default());
        let ns = seeder.namespace(&ws_plain.0, NamespaceConfig::default());
        let wf = |v: Value| -> WireValue { serde_json::from_value(v).expect("wire value") };
        let fk = |parts: &[&str]| -> FlockKey {
            serde_json::from_value(json!(parts)).expect("flock key")
        };
        let mut ops = Vec::new();
        let mut add_doc = |doc_id: String, fields: Vec<(&str, Value)>| {
            let map: std::collections::BTreeMap<String, WireValue> = fields
                .into_iter()
                .map(|(k, v)| (k.to_owned(), wf(v)))
                .collect();
            ops.extend(upsert_doc(&doc_id, map, std::iter::empty::<String>()));
        };
        add_doc(
            "machine-m_remote_a".to_owned(),
            vec![
                ("id", json!("m_remote_a")),
                ("ownerUserId", json!("cloud-user-1")),
                ("name", json!("Cloud MacBook")),
                ("protocolCapabilities", json!({ "sessionHistory": 5 })),
            ],
        );
        add_doc(
            "machine-m_remote_loro".to_owned(),
            vec![
                ("id", json!("m_remote_loro")),
                ("ownerUserId", json!("cloud-user-1")),
                ("name", json!("Legacy Loro Box")),
                ("protocolCapabilities", json!({ "sessionHistory": 4 })),
            ],
        );
        add_doc(
            "machine-m_teammate".to_owned(),
            vec![
                ("id", json!("m_teammate")),
                ("ownerUserId", json!("teammate-2")),
                ("name", json!("Teammate Box")),
                ("sharedWithTeam", json!(true)),
                ("protocolCapabilities", json!({ "sessionHistory": 5 })),
            ],
        );
        add_doc(
            format!("session-{}", sid_existing.0),
            vec![
                ("id", json!(sid_existing.0)),
                ("title", json!("Parent Roost Session")),
                ("historyBackend", json!("roost")),
                ("machineId", json!("m_remote_a")),
                ("userId", json!("cloud-user-1")),
                ("projectId", json!("m_remote_a:local:lp_main")),
                (
                    "project",
                    json!({ "kind": "local", "localProjectId": "lp_main" }),
                ),
                ("updatedAt", json!(1_760_000_003_000i64)),
            ],
        );
        add_doc(
            format!("session-{}", sid_loro.0),
            vec![
                ("id", json!(sid_loro.0)),
                ("title", json!("Legacy Cloud Loro")),
                ("machineId", json!("m_remote_a")),
                ("userId", json!("cloud-user-1")),
                ("updatedAt", json!(1_760_000_001_000i64)),
            ],
        );
        ns.meta().batch(ops, None).await.expect("seed meta");

        // Machine flock for m_remote_a (Roost capable + agentConfig + localProject).
        let mf_a = ns.flock(format!("{}:mf:m_remote_a", ws_plain.0));
        mf_a.batch(
            vec![
                FlockOp::Put {
                    key: fk(&["agentConfig", "cfg_claude"]),
                    value: wf(json!({
                        "id": "cfg_claude",
                        "name": "Claude",
                        "machineId": "m_remote_a",
                        "cliType": "builtin",
                        "agentType": "claude-code",
                        "enabled": true,
                    })),
                },
                FlockOp::Put {
                    key: fk(&["localProject", "lp_main"]),
                    value: wf(json!({
                        "id": "lp_main",
                        "name": "Lody",
                        "machineId": "m_remote_a",
                        "rootPath": "/work/lody",
                        "githubRepoFullName": "LodyAI/lody",
                        "enabled": true,
                    })),
                },
            ],
            None,
        )
        .await
        .expect("seed mf_a");

        // Legacy Loro-only machine flock.
        let mf_loro = ns.flock(format!("{}:mf:m_remote_loro", ws_plain.0));
        mf_loro
            .batch(
                vec![
                    FlockOp::Put {
                        key: fk(&["agentConfig", "cfg_legacy"]),
                        value: wf(json!({
                            "id": "cfg_legacy",
                            "name": "Legacy",
                            "machineId": "m_remote_loro",
                            "cliType": "builtin",
                            "agentType": "claude-code",
                            "enabled": true,
                        })),
                    },
                    FlockOp::Put {
                        key: fk(&["localProject", "lp_legacy"]),
                        value: wf(json!({
                            "id": "lp_legacy",
                            "name": "LegacyProj",
                            "machineId": "m_remote_loro",
                            "rootPath": "/work/legacy",
                            "enabled": true,
                        })),
                    },
                ],
                None,
            )
            .await
            .expect("seed mf_loro");

        // Teammate machine flock with unshared private localProject.
        let mf_team = ns.flock(format!("{}:mf:m_teammate", ws_plain.0));
        mf_team
            .batch(
                vec![
                    FlockOp::Put {
                        key: fk(&["agentConfig", "cfg_team"]),
                        value: wf(json!({
                            "id": "cfg_team",
                            "name": "TeamClaude",
                            "machineId": "m_teammate",
                            "cliType": "builtin",
                            "agentType": "claude-code",
                            "enabled": true,
                        })),
                    },
                    FlockOp::Put {
                        key: fk(&["localProject", "lp_private"]),
                        value: wf(json!({
                            "id": "lp_private",
                            "name": "PrivateProj",
                            "machineId": "m_teammate",
                            "rootPath": "/work/private",
                            "enabled": true,
                        })),
                    },
                ],
                None,
            )
            .await
            .expect("seed mf_team");

        hub.suspend_storage().await.expect("suspend seed hub");
    }

    let mock_rpc = Arc::new(MockCloudRemoteMachineRpc::new());
    mock_rpc.set_pending(
        &sid_existing.0,
        vec![
            json!({
                "interactionId": "int-approve-1",
                "turnId": "asst-turn-1",
                "createdAt": 1_760_000_100_000u64,
                "toolCall": {
                    "type": "tool_call",
                    "toolCallId": "tc-exec-1",
                    "title": "Run cargo test",
                    "kind": "execute",
                    "status": "pending",
                    "rawInput": { "command": "cargo test", "apiKey": "sk-must-strip" },
                    "rawOutput": "SECRET_OUT",
                    "permissionRequest": {
                        "requestId": "req-approve-1",
                        "options": [
                            { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                            { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
                        ]
                    }
                }
            }),
            json!({
                "interactionId": "int-ask-2",
                "turnId": "asst-turn-1",
                "createdAt": 1_760_000_101_000u64,
                "toolCall": {
                    "type": "tool_call",
                    "toolCallId": "tc-ask-2",
                    "title": "Choose deployment target",
                    "kind": "other",
                    "status": "pending",
                    "permissionRequest": {
                        "requestId": "req-ask-2",
                        "options": [
                            { "optionId": "answer", "name": "Submit", "kind": "allow_once" },
                            { "optionId": "cancel", "name": "Cancel", "kind": "reject_once" }
                        ],
                        "_meta": {
                            "claudeCode": {
                                "askUserQuestion": {
                                    "questions": [{
                                        "id": "env",
                                        "header": "Target",
                                        "question": "Deploy where?",
                                        "options": [{ "label": "Staging" }, { "label": "Prod" }]
                                    }]
                                }
                            },
                            "leakedInternal": "drop-me"
                        }
                    }
                }
            }),
        ],
    );

    let make_state = |label: &str, rpc: Arc<MockCloudRemoteMachineRpc>| {
        let home_s = home.to_string_lossy().into_owned();
        let data_s = data_dir.to_string_lossy().into_owned();
        let visibility = visibility.clone();
        let data_dir = data_dir.clone();
        let label = label.to_owned();
        async move {
            let env = HostEnv::from_lookup(|key| match key {
                keys::HOME => Some(home_s.clone()),
                keys::LODY_DATA_DIR => Some(data_s.clone()),
                keys::LODY_PLATFORM => Some("cloud".to_owned()),
                keys::LODY_MCP_HTTP_DISABLED => Some("1".to_owned()),
                keys::USER => Some("tester".to_owned()),
                _ => None,
            })
            .expect("env");
            let backend = Arc::new(FakePlaintextCloudBackend::new("cloud-user-1", visibility));
            let clock = Arc::new(VirtualClock::new(1_760_000_200_000));
            let ids = Arc::new(SequentialIdGenerator::new(1));
            let mut cfg = AppServerAssemblyConfig::new(data_dir, label, None, clock, ids);
            cfg.initial_agent_subsystem_enabled = false;
            cfg.desktop_host_managed = true;
            cfg.daemon_config.desktop_host_managed = true;
            cfg.daemon_config.use_storage_lease = false;
            cfg.daemon_config.enable_local_ipc = false;
            cfg.daemon_config.host_env = Some(env);
            cfg.server_profile = Some(backend.profile.clone());
            cfg.control_backend = Some(backend);
            cfg.remote_machine_rpc = Some(rpc);
            Box::pin(build_assembled_server_state(cfg))
                .await
                .expect("assemble cloud 2ab server")
        }
    };

    // --- Boot 1: Task 2A (Approvals + AskUserQuestion) & Task 2B (Create-Session + First Message) ---
    let state1 = make_state("host-cloud-2ab-1", Arc::clone(&mock_rpc)).await;
    state1
        .ports
        .host_control
        .start_daemon(
            DaemonStartParams {
                workspace_id: Some(ws_plain.clone()),
                read_only_offline: false,
                account_id: Some("cloud-user-1".to_owned()),
            },
            1,
        )
        .await
        .expect("start daemon");
    state1
        .ports
        .client_port
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_owned(),
            workspace_id: Some(ws_plain.clone()),
            payload: serde_json::to_value(&WorkspaceSecurityMode::Plaintext).expect("plain"),
        })
        .await
        .expect("pin plain");

    let socket1 = tmp.path().join("cloud-2ab-1.sock");
    let server1 = start_uds_server(&socket1, Arc::clone(&state1)).expect("uds1");
    let (token1, _) = state1.tokens.mint_ui_token(
        state1.ports.ids.as_ref(),
        state1.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui = Pipe::connect(&socket1).await;
    handshake(&mut ui, &token1).await;

    let att = ui
        .request(
            10,
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": ws_plain.0 }),
        )
        .await;
    assert!(att.get("error").is_none(), "{att}");
    let _attached: WorkspaceAttachResult =
        serde_json::from_value(att["result"].clone()).expect("attach");

    // 2A.1: Live view/watch(Query::Interactions) returns both approval and AskUserQuestion with sanitized toolCall.
    let watch_int = ui
        .request(
            11,
            METHOD_VIEW_WATCH,
            serde_json::to_value(Watch {
                query: Query::Interactions {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                },
                window: Window::tail(16, MESSAGE_BYTES),
                push: Some(Push {
                    frames: 8,
                    bytes: MESSAGE_BYTES,
                    replace: true,
                }),
                replace: None,
            })
            .expect("watch interactions"),
        )
        .await;
    assert!(watch_int.get("error").is_none(), "{watch_int}");
    let watch_str = watch_int.to_string();
    for secret in [
        "sk-must-strip",
        "SECRET_OUT",
        "drop-me",
        "int-approve-1",
        "int-ask-2",
    ] {
        assert!(
            !watch_str.contains(secret),
            "interaction watch leaked {secret}"
        );
    }
    let items = watch_int["result"]["page"]["items"]
        .as_array()
        .expect("interaction items");
    assert_eq!(items.len(), 2, "{watch_int}");
    let approve_row = items
        .iter()
        .find(|r| r["id"] == "req-approve-1")
        .expect("approve row");
    let ask_row = items
        .iter()
        .find(|r| r["id"] == "req-ask-2")
        .expect("ask row");
    let approve_token = approve_row["detail"]["interaction"]["bindingToken"]
        .as_str()
        .expect("approve bindingToken")
        .to_owned();
    let ask_token = ask_row["detail"]["interaction"]["bindingToken"]
        .as_str()
        .expect("ask bindingToken")
        .to_owned();
    assert_eq!(
        approve_row["detail"]["interaction"]["turnId"],
        json!("asst-turn-1")
    );
    assert_eq!(
        ask_row["detail"]["interaction"]["toolCall"]["permissionRequest"]["_meta"]["claudeCode"]["askUserQuestion"]
            ["questions"][0]["header"],
        json!("Target")
    );

    // 2A.2: Legacy cloud Loro session returns honest Unsupported for Query::Interactions.
    let loro_int = ui
        .request(
            12,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::Interactions {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_loro.clone(),
                },
                window: Window::tail(16, MESSAGE_BYTES),
            }))
            .expect("loro interactions"),
        )
        .await;
    assert_rpc_err(
        &loro_int,
        error_codes::UNAVAILABLE,
        "unsupported",
        "legacy cloud loro interactions must return unsupported",
    );

    // 2A.3: Forged meta key in interaction/respond rejected with INVALID_PARAMS (-32602),
    // and cross-machine mismatch rejected with UNAUTHORIZED.
    let forged_reply = ui
        .request(
            13,
            METHOD_INTERACTION_RESPOND,
            serde_json::to_value(InteractionRespondParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                request_id: "req-ask-2".to_owned(),
                binding_token: ask_token.clone(),
                answer: InteractionAnswer::Select {
                    option_ids: vec!["answer".to_owned()],
                },
                notes: None,
                meta: Some(json!({ "forged": true })),
            })
            .expect("forged reply"),
        )
        .await;
    assert_eq!(
        forged_reply["error"]["code"],
        error_codes::INVALID_PARAMS,
        "{forged_reply}"
    );

    let wrong_machine_reply = ui
        .request(
            135,
            METHOD_INTERACTION_RESPOND,
            serde_json::to_value(InteractionRespondParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_b".to_owned()),
                },
                request_id: "req-approve-1".to_owned(),
                binding_token: approve_token.clone(),
                answer: InteractionAnswer::Select {
                    option_ids: vec!["allow_once".to_owned()],
                },
                notes: None,
                meta: None,
            })
            .expect("wrong machine reply"),
        )
        .await;
    assert_rpc_err(
        &wrong_machine_reply,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "mismatched machine_id must be rejected on plaintext cloud interaction/respond",
    );

    // 2A.3b: interaction/hold resolves opaque bindingToken -> forwards exact
    // (interactionId, turnId, requestId) to remote m_remote_a without leaking interactionId,
    // rejects cross-machine mismatch with UNAUTHORIZED, and degrades quietly when the remote
    // machine is an older executor without hold support.
    let wrong_machine_hold = ui
        .request(
            136,
            METHOD_INTERACTION_HOLD,
            serde_json::to_value(InteractionHoldParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_b".to_owned()),
                },
                request_id: "req-ask-2".to_owned(),
                binding_token: ask_token.clone(),
            })
            .expect("wrong machine hold"),
        )
        .await;
    assert_rpc_err(
        &wrong_machine_hold,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "mismatched machine_id must be rejected on plaintext cloud interaction/hold",
    );

    let hold_resp = ui
        .request(
            137,
            METHOD_INTERACTION_HOLD,
            serde_json::to_value(InteractionHoldParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                request_id: "req-ask-2".to_owned(),
                binding_token: ask_token.clone(),
            })
            .expect("hold ask"),
        )
        .await;
    assert!(hold_resp.get("error").is_none(), "{hold_resp}");
    assert!(
        !hold_resp.to_string().contains("int-ask-2"),
        "interaction/hold response must not leak interactionId: {hold_resp}"
    );
    let hold_res: InteractionHoldResult =
        serde_json::from_value(hold_resp["result"].clone()).expect("hold res");
    assert_eq!(hold_res.request_id, "req-ask-2");
    assert_eq!(hold_res.outcome, InteractionHoldOutcome::Held);
    {
        let holds = mock_rpc.recorded_holds.lock();
        let last = holds.last().expect("hold rpc recorded");
        assert_eq!(last.0, "m_remote_a");
        assert_eq!(last.1["sessionId"], json!(sid_existing.0));
        assert_eq!(last.1["hold"]["interactionId"], json!("int-ask-2"));
        assert_eq!(last.1["hold"]["turnId"], json!("asst-turn-1"));
        assert_eq!(last.1["hold"]["requestId"], json!("req-ask-2"));
    }

    // Old remote executor rejecting session/hold-interaction with CapabilityUnavailable
    // degrades quietly to Outcome::Unsupported with NO JSON-RPC error.
    mock_rpc
        .force_unsupported_hold
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let old_exec_hold = ui
        .request(
            138,
            METHOD_INTERACTION_HOLD,
            serde_json::to_value(InteractionHoldParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                request_id: "req-ask-2".to_owned(),
                binding_token: ask_token.clone(),
            })
            .expect("old exec hold"),
        )
        .await;
    mock_rpc
        .force_unsupported_hold
        .store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(old_exec_hold.get("error").is_none(), "{old_exec_hold}");
    let old_exec_res: InteractionHoldResult =
        serde_json::from_value(old_exec_hold["result"].clone()).expect("old exec hold res");
    assert_eq!(old_exec_res.outcome, InteractionHoldOutcome::Unsupported);

    // 2A.4: Reply to regular approval -> Accepted + forwarded to m_remote_a.
    let approve_resp = ui
        .request(
            14,
            METHOD_INTERACTION_RESPOND,
            serde_json::to_value(InteractionRespondParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                request_id: "req-approve-1".to_owned(),
                binding_token: approve_token.clone(),
                answer: InteractionAnswer::Select {
                    option_ids: vec!["allow_once".to_owned()],
                },
                notes: None,
                meta: None,
            })
            .expect("approve reply"),
        )
        .await;
    assert!(approve_resp.get("error").is_none(), "{approve_resp}");
    let approve_res: InteractionRespondResult =
        serde_json::from_value(approve_resp["result"].clone()).expect("approve res");
    assert_eq!(approve_res.outcome, InteractionRespondOutcome::Accepted);

    // 2A.5: Re-answering the cleared approval returns Stale.
    let stale_resp = ui
        .request(
            15,
            METHOD_INTERACTION_RESPOND,
            serde_json::to_value(InteractionRespondParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                request_id: "req-approve-1".to_owned(),
                binding_token: approve_token.clone(),
                answer: InteractionAnswer::Select {
                    option_ids: vec!["allow_once".to_owned()],
                },
                notes: None,
                meta: None,
            })
            .expect("stale reply"),
        )
        .await;
    assert!(stale_resp.get("error").is_none(), "{stale_resp}");
    let stale_res: InteractionRespondResult =
        serde_json::from_value(stale_resp["result"].clone()).expect("stale res");
    assert_eq!(stale_res.outcome, InteractionRespondOutcome::Stale);

    // 2A.5b: Holding the already-cleared approval returns Stale quietly.
    let stale_hold = ui
        .request(
            151,
            METHOD_INTERACTION_HOLD,
            serde_json::to_value(InteractionHoldParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                request_id: "req-approve-1".to_owned(),
                binding_token: approve_token.clone(),
            })
            .expect("stale hold"),
        )
        .await;
    assert!(stale_hold.get("error").is_none(), "{stale_hold}");
    let stale_hold_res: InteractionHoldResult =
        serde_json::from_value(stale_hold["result"].clone()).expect("stale hold res");
    assert_eq!(stale_hold_res.outcome, InteractionHoldOutcome::Stale);

    // 2A.6: Reply to AskUserQuestion carrying structured _meta answers:
    // first simulate remote "rejected" disposition -> fails cleanly with InvalidRequest,
    // then clear rejection -> Accepted + _meta reaches remote machine.
    let ask_meta = json!({
        "claudeCode": {
            "askUserQuestion": {
                "answers": { "env": "Staging" }
            }
        }
    });
    *mock_rpc.force_reject_request_id.lock() = Some("req-ask-2".to_owned());
    let rejected_resp = ui
        .request(
            159,
            METHOD_INTERACTION_RESPOND,
            serde_json::to_value(InteractionRespondParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                request_id: "req-ask-2".to_owned(),
                binding_token: ask_token.clone(),
                answer: InteractionAnswer::Select {
                    option_ids: vec!["answer".to_owned()],
                },
                notes: None,
                meta: Some(ask_meta.clone()),
            })
            .expect("rejected ask reply"),
        )
        .await;
    assert_eq!(
        rejected_resp["error"]["code"],
        error_codes::INVALID_PARAMS,
        "{rejected_resp}"
    );
    *mock_rpc.force_reject_request_id.lock() = None;

    let ask_resp = ui
        .request(
            16,
            METHOD_INTERACTION_RESPOND,
            serde_json::to_value(InteractionRespondParams {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_existing.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                request_id: "req-ask-2".to_owned(),
                binding_token: ask_token,
                answer: InteractionAnswer::Select {
                    option_ids: vec!["answer".to_owned()],
                },
                notes: None,
                meta: Some(ask_meta.clone()),
            })
            .expect("ask reply"),
        )
        .await;
    assert!(ask_resp.get("error").is_none(), "{ask_resp}");
    let ask_res: InteractionRespondResult =
        serde_json::from_value(ask_resp["result"].clone()).expect("ask res");
    assert_eq!(ask_res.outcome, InteractionRespondOutcome::Accepted);

    // Verify the remote machine received both replies with exact interactionId, turnId, and _meta.
    {
        let replies = mock_rpc.recorded_replies.lock();
        let approve_wire = replies
            .iter()
            .find(|(_, _, p)| p["reply"]["requestId"] == "req-approve-1")
            .expect("approve rpc recorded");
        assert_eq!(approve_wire.0, "m_remote_a");
        assert_eq!(
            approve_wire.2["reply"]["interactionId"],
            json!("int-approve-1")
        );
        assert_eq!(approve_wire.2["reply"]["turnId"], json!("asst-turn-1"));
        assert_eq!(
            approve_wire.2["reply"]["outcome"]["optionId"],
            json!("allow_once")
        );

        let ask_wire = replies
            .iter()
            .find(|(_, _, p)| p["reply"]["requestId"] == "req-ask-2")
            .expect("ask rpc recorded");
        assert_eq!(ask_wire.0, "m_remote_a");
        assert_eq!(ask_wire.2["reply"]["interactionId"], json!("int-ask-2"));
        assert_eq!(ask_wire.2["reply"]["outcome"]["optionId"], json!("answer"));
        assert_eq!(ask_wire.2["reply"]["outcome"]["_meta"], ask_meta);
    }

    // 2A.7: Live view/watch(Query::Interactions) emits updated empty list on its bounded refresh.
    let mut saw_empty_push = false;
    for _ in 0..8 {
        let notice = tokio::time::timeout(Duration::from_secs(6), ui.recv_notice())
            .await
            .expect("interactions cleared push timeout");
        if notice.get("method").and_then(Value::as_str) == Some(METHOD_VIEW_CHANGED) {
            if let (Some(watch_id), Some(seq)) = (
                notice.pointer("/params/watchId").and_then(Value::as_u64),
                notice.pointer("/params/seq").and_then(Value::as_u64),
            ) {
                ui.send(&JsonRpcNotification::new(
                    lody_app_protocol::METHOD_VIEW_ACK,
                    Some(json!({ "watchId": watch_id, "seq": seq })),
                ))
                .await;
            }
            if notice
                .pointer("/params/page/items")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty)
            {
                saw_empty_push = true;
                break;
            }
        }
    }
    assert!(
        saw_empty_push,
        "live Query::Interactions watch must push cleared list after replies"
    );

    // 2B.1: Create-Session + First Message (LocalProject with worktree + role + runConfig).
    let sid_new_local = SessionId("20000000-0000-4000-8000-000000000001".to_owned());
    let turn_local_1 = InputId("30000000-0000-4000-8000-000000000001".to_owned());
    let create_local_submit = Submit {
        target: Target {
            workspace_id: ws_plain.clone(),
            session_id: sid_new_local.clone(),
            machine_id: MachineId("m_remote_a".to_owned()),
        },
        input_id: turn_local_1.clone(),
        text: "Build cloud canonical first turn".to_owned(),
        prompt: None,
        mode: SendMode::Send {},
        attachments: Vec::new(),
        quotes: Vec::new(),
        run_config: Some(TurnRunConfig {
            agent_config_id: Some("cfg_claude".to_owned()),
            agent_role_id: Some(Some("role_dev".to_owned())),
            agent_role_revision: Some(2),
            mode_id: Some("plan".to_owned()),
            model_id: Some("claude-opus-4-6".to_owned()),
            ..TurnRunConfig::default()
        }),
        create_session: Some(CreateSessionParams {
            source: CreateSessionSource::Project {
                project_id: LocalProjectId("lp_main".to_owned()),
            },
            title: Some("Cloud Local Session".to_owned()),
            base_branch: Some("feat/cloud".to_owned()),
            use_worktree: Some(true),
        }),
    };
    let create_local_resp = ui
        .request(
            20,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(&create_local_submit).expect("create local"),
        )
        .await;
    assert!(
        create_local_resp.get("error").is_none(),
        "{create_local_resp}"
    );
    assert_eq!(create_local_resp["result"]["result"], json!("accepted"));

    // Idempotent retry of the exact same (sessionId, inputId) returns Accepted without error.
    let retry_local_resp = ui
        .request(
            21,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(&create_local_submit).expect("retry local"),
        )
        .await;
    assert!(
        retry_local_resp.get("error").is_none(),
        "{retry_local_resp}"
    );
    assert_eq!(retry_local_resp["result"]["result"], json!("accepted"));

    // New session's first turn is immediately readable via Query::History and PointQuery::InputReceipt.
    let new_hist = ui
        .request(
            22,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::History {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_new_local.clone(),
                    projection: Projection::Turns,
                },
                window: Window::tail(10, MESSAGE_BYTES),
            }))
            .expect("new hist"),
        )
        .await;
    assert!(new_hist.get("error").is_none(), "{new_hist}");
    let new_items = new_hist["result"]["page"]["items"]
        .as_array()
        .expect("new items");
    assert_eq!(new_items.len(), 1, "{new_hist}");
    assert_eq!(new_items[0]["id"], json!(turn_local_1.0));
    assert!(
        new_items[0]["body"]
            .as_str()
            .unwrap_or_default()
            .contains("Build cloud canonical first turn")
    );

    let new_receipt = ui
        .request(
            23,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Point(PointRead {
                query: PointQuery::InputReceipt(InputKey {
                    target: Target {
                        workspace_id: ws_plain.clone(),
                        session_id: sid_new_local.clone(),
                        machine_id: MachineId("m_remote_a".to_owned()),
                    },
                    input_id: turn_local_1.clone(),
                }),
            }))
            .expect("new receipt"),
        )
        .await;
    assert!(new_receipt.get("error").is_none(), "{new_receipt}");
    assert_eq!(new_receipt["result"]["result"], json!("accepted"));

    // 2B.2: Create-Session + First Message (GithubRepo).
    let sid_new_gh = SessionId("20000000-0000-4000-8000-000000000002".to_owned());
    let turn_gh_1 = InputId("30000000-0000-4000-8000-000000000002".to_owned());
    let create_gh_resp = ui
        .request(
            24,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_new_gh.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                input_id: turn_gh_1.clone(),
                text: "Review GitHub repo PR".to_owned(),
                prompt: None,
                mode: SendMode::Send {},
                attachments: Vec::new(),
                quotes: Vec::new(),
                run_config: Some(TurnRunConfig {
                    agent_config_id: Some("cfg_claude".to_owned()),
                    ..TurnRunConfig::default()
                }),
                create_session: Some(CreateSessionParams {
                    source: CreateSessionSource::GithubRepo {
                        repo_full_name: "LodyAI/lody".to_owned(),
                    },
                    title: Some("GitHub PR Review".to_owned()),
                    base_branch: Some("main".to_owned()),
                    use_worktree: None,
                }),
            })
            .expect("create gh"),
        )
        .await;
    assert!(create_gh_resp.get("error").is_none(), "{create_gh_resp}");
    assert_eq!(create_gh_resp["result"]["result"], json!("accepted"));

    // 2B.3: Create-Session + First Message (ParentSession child tab).
    let sid_new_child = SessionId("20000000-0000-4000-8000-000000000003".to_owned());
    let turn_child_1 = InputId("30000000-0000-4000-8000-000000000003".to_owned());
    let create_child_resp = ui
        .request(
            25,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: sid_new_child.clone(),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                input_id: turn_child_1.clone(),
                text: "Investigate child tab".to_owned(),
                prompt: None,
                mode: SendMode::Send {},
                attachments: Vec::new(),
                quotes: Vec::new(),
                run_config: Some(TurnRunConfig {
                    agent_config_id: Some("cfg_claude".to_owned()),
                    ..TurnRunConfig::default()
                }),
                create_session: Some(CreateSessionParams {
                    source: CreateSessionSource::ParentSession {
                        parent_session_id: sid_existing.clone(),
                    },
                    title: Some("Child Tab".to_owned()),
                    base_branch: None,
                    use_worktree: None,
                }),
            })
            .expect("create child"),
        )
        .await;
    assert!(
        create_child_resp.get("error").is_none(),
        "{create_child_resp}"
    );
    assert_eq!(create_child_resp["result"]["result"], json!("accepted"));

    // Verify fast-path session/dispatch-turn RPCs reached m_remote_a for all 3 creations.
    {
        let dispatches = mock_rpc.recorded_dispatches.lock();
        let dispatched_sids: Vec<&str> = dispatches
            .iter()
            .filter_map(|(mid, p)| (mid == "m_remote_a").then(|| p["sessionId"].as_str())?)
            .collect();
        assert!(
            dispatched_sids.contains(&sid_new_local.0.as_str()),
            "{dispatched_sids:?}"
        );
        assert!(
            dispatched_sids.contains(&sid_new_gh.0.as_str()),
            "{dispatched_sids:?}"
        );
        assert!(
            dispatched_sids.contains(&sid_new_child.0.as_str()),
            "{dispatched_sids:?}"
        );
    }

    // 2B.4: Security & capability fencing for cloud creation.
    // Unshared local project on teammate machine -> Unauthorized.
    let unshared_resp = ui
        .request(
            26,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: SessionId("20000000-0000-4000-8000-000000000099".to_owned()),
                    machine_id: MachineId("m_teammate".to_owned()),
                },
                input_id: InputId("30000000-0000-4000-8000-000000000099".to_owned()),
                text: "Attempt unshared project".to_owned(),
                prompt: None,
                mode: SendMode::Send {},
                attachments: Vec::new(),
                quotes: Vec::new(),
                run_config: Some(TurnRunConfig {
                    agent_config_id: Some("cfg_team".to_owned()),
                    ..TurnRunConfig::default()
                }),
                create_session: Some(CreateSessionParams {
                    source: CreateSessionSource::Project {
                        project_id: LocalProjectId("lp_private".to_owned()),
                    },
                    title: None,
                    base_branch: None,
                    use_worktree: None,
                }),
            })
            .expect("unshared create"),
        )
        .await;
    assert_rpc_err(
        &unshared_resp,
        error_codes::UNAUTHORIZED,
        "unauthorized",
        "unshared teammate local project must be denied",
    );

    // Legacy loro-only machine -> Unsupported.
    let legacy_machine_resp = ui
        .request(
            27,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: SessionId("20000000-0000-4000-8000-000000000098".to_owned()),
                    machine_id: MachineId("m_remote_loro".to_owned()),
                },
                input_id: InputId("30000000-0000-4000-8000-000000000098".to_owned()),
                text: "Attempt legacy loro machine".to_owned(),
                prompt: None,
                mode: SendMode::Send {},
                attachments: Vec::new(),
                quotes: Vec::new(),
                run_config: Some(TurnRunConfig {
                    agent_config_id: Some("cfg_legacy".to_owned()),
                    ..TurnRunConfig::default()
                }),
                create_session: Some(CreateSessionParams {
                    source: CreateSessionSource::Project {
                        project_id: LocalProjectId("lp_legacy".to_owned()),
                    },
                    title: None,
                    base_branch: None,
                    use_worktree: None,
                }),
            })
            .expect("legacy machine create"),
        )
        .await;
    assert_rpc_err(
        &legacy_machine_resp,
        error_codes::UNAVAILABLE,
        "unsupported",
        "legacy loro-only machine must return unsupported",
    );

    // ProjectGroup creation -> Unsupported (stays on legacy path).
    let group_resp = ui
        .request(
            28,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(Submit {
                target: Target {
                    workspace_id: ws_plain.clone(),
                    session_id: SessionId("20000000-0000-4000-8000-000000000097".to_owned()),
                    machine_id: MachineId("m_remote_a".to_owned()),
                },
                input_id: InputId("30000000-0000-4000-8000-000000000097".to_owned()),
                text: "Attempt project group".to_owned(),
                prompt: None,
                mode: SendMode::Send {},
                attachments: Vec::new(),
                quotes: Vec::new(),
                run_config: Some(TurnRunConfig {
                    agent_config_id: Some("cfg_claude".to_owned()),
                    ..TurnRunConfig::default()
                }),
                create_session: Some(CreateSessionParams {
                    source: CreateSessionSource::ProjectGroup {
                        project_group_id: "pg-1".to_owned(),
                        members: Vec::new(),
                    },
                    title: None,
                    base_branch: None,
                    use_worktree: None,
                }),
            })
            .expect("group create"),
        )
        .await;
    assert_rpc_err(
        &group_resp,
        error_codes::UNAVAILABLE,
        "unsupported",
        "projectGroup creation must stay on legacy path",
    );

    // Verify newly created root sessions appear in Query::Navigation.
    let nav_list = NavigationList::Active {
        scope: NavigationScope::Team,
        owners: None,
        machines: None,
        projects: None,
        group_by: NavigationGroupBy::Recent,
        zone: "UTC".to_owned(),
        search: None,
    };
    let groups = ui
        .request(
            29,
            METHOD_VIEW_READ,
            serde_json::to_value(Read::Page(PageRequest {
                query: Query::Navigation {
                    workspace_id: ws_plain.clone(),
                    list: Box::new(nav_list.clone()),
                    part: Box::new(NavigationPart::Groups {}),
                },
                window: Window {
                    at: Position::Head,
                    rows: 20,
                    bytes: MESSAGE_BYTES,
                },
            }))
            .expect("nav groups"),
        )
        .await;
    let layout_rev = groups["result"]["page"]["revision"]
        .as_u64()
        .expect("layout rev");
    let mut nav_ids = Vec::new();
    for (req_id, grp) in (200u32..).zip(
        groups["result"]["page"]["items"]
            .as_array()
            .expect("groups")
            .iter()
            .filter_map(|r| r["id"].as_str().map(str::to_owned)),
    ) {
        let roots = ui
            .request(
                req_id,
                METHOD_VIEW_READ,
                serde_json::to_value(Read::Page(PageRequest {
                    query: Query::Navigation {
                        workspace_id: ws_plain.clone(),
                        list: Box::new(nav_list.clone()),
                        part: Box::new(NavigationPart::Roots {
                            group: grp,
                            layout: layout_rev,
                        }),
                    },
                    window: Window {
                        at: Position::Head,
                        rows: 20,
                        bytes: MESSAGE_BYTES,
                    },
                }))
                .expect("nav roots"),
            )
            .await;
        for row in roots["result"]["page"]["items"].as_array().expect("roots") {
            if let Some(id) = row["id"].as_str() {
                nav_ids.push(id.to_owned());
            }
        }
    }
    assert!(nav_ids.contains(&sid_new_local.0), "{nav_ids:?}");
    assert!(nav_ids.contains(&sid_new_gh.0), "{nav_ids:?}");

    ui.close().await;
    server1.shutdown().await;
    state1.shutdown_storage().await;

    // A creation cut off after its first turn was sealed but before `:meta` was published leaves
    // exactly these rows missing. Sending the same input again must finish it, not stay busy.
    {
        let hub =
            LoroEngineHub::open_dir(&data_dir, MachineId("m_desktop".to_owned())).expect("hub");
        let writer = hub.engine().connect_in_process(ClientOptions::default());
        let ns = writer.namespace(&ws_plain.0, NamespaceConfig::default());
        let doc_id = format!("session-{}", sid_new_local.0);
        let fk = |parts: Value| -> FlockKey { serde_json::from_value(parts).expect("flock key") };
        let mut ops = vec![FlockOp::Delete {
            key: fk(json!(["e", doc_id])),
        }];
        ops.extend(
            [
                "agentConfigId",
                "agentRoleId",
                "agentRoleRevision",
                "agentType",
                "cliType",
                "createdAt",
                "historyBackend",
                "id",
                "isArchived",
                "isPinned",
                "isWorktree",
                "lastMessageAt",
                "lastUserActivityAt",
                "latestUserMsgId",
                "machineId",
                "messageQueueUpdatedAt",
                "ownerUserId",
                "project",
                "projectId",
                "repoFullName",
                "status",
                "title",
                "titleSource",
                "userId",
            ]
            .map(|field| FlockOp::Delete {
                key: fk(json!(["m", doc_id, field])),
            }),
        );
        ns.meta().batch(ops, None).await.expect("unpublish meta");
        hub.suspend_storage().await.expect("suspend unpublish hub");
    }

    // --- Boot 2: cold restart from disk confirms all 3 newly created sessions + turns persist ---
    let state2 = make_state("host-cloud-2ab-2", Arc::clone(&mock_rpc)).await;
    state2
        .ports
        .host_control
        .start_daemon(
            DaemonStartParams {
                workspace_id: Some(ws_plain.clone()),
                read_only_offline: false,
                account_id: Some("cloud-user-1".to_owned()),
            },
            1,
        )
        .await
        .expect("start daemon 2");
    state2
        .ports
        .client_port
        .execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_owned(),
            workspace_id: Some(ws_plain.clone()),
            payload: serde_json::to_value(&WorkspaceSecurityMode::Plaintext).expect("plain 2"),
        })
        .await
        .expect("pin plain 2");

    let socket2 = tmp.path().join("cloud-2ab-2.sock");
    let server2 = start_uds_server(&socket2, Arc::clone(&state2)).expect("uds2");
    let (token2, _) = state2.tokens.mint_ui_token(
        state2.ports.ids.as_ref(),
        state2.ports.clock.as_ref(),
        None,
        None,
    );
    let mut ui2 = Pipe::connect(&socket2).await;
    handshake(&mut ui2, &token2).await;
    let att2 = ui2
        .request(
            30,
            METHOD_WORKSPACE_ATTACH,
            json!({ "workspaceId": ws_plain.0 }),
        )
        .await;
    assert!(att2.get("error").is_none(), "{att2}");

    let receipt_params = serde_json::to_value(Read::Point(PointRead {
        query: PointQuery::InputReceipt(InputKey {
            target: create_local_submit.target.clone(),
            input_id: turn_local_1.clone(),
        }),
    }))
    .expect("unpublished receipt");
    let unpublished = ui2.request(40, METHOD_VIEW_READ, receipt_params).await;
    assert!(unpublished.get("error").is_some(), "{unpublished}");
    let resumed = ui2
        .request(
            41,
            METHOD_INPUT_SUBMIT,
            serde_json::to_value(&create_local_submit).expect("resume local"),
        )
        .await;
    assert!(resumed.get("error").is_none(), "{resumed}");
    assert_eq!(resumed["result"]["result"], json!("accepted"));

    for (req_id, sid, expected_turn, expected_text) in [
        (
            31,
            &sid_new_local,
            &turn_local_1,
            "Build cloud canonical first turn",
        ),
        (32, &sid_new_gh, &turn_gh_1, "Review GitHub repo PR"),
        (33, &sid_new_child, &turn_child_1, "Investigate child tab"),
    ] {
        let hist = ui2
            .request(
                req_id,
                METHOD_VIEW_READ,
                serde_json::to_value(Read::Page(PageRequest {
                    query: Query::History {
                        workspace_id: ws_plain.clone(),
                        session_id: sid.clone(),
                        projection: Projection::Turns,
                    },
                    window: Window::tail(10, MESSAGE_BYTES),
                }))
                .expect("cold hist"),
            )
            .await;
        assert!(hist.get("error").is_none(), "{hist}");
        let items = hist["result"]["page"]["items"].as_array().expect("items");
        assert_eq!(items.len(), 1, "{hist}");
        assert_eq!(items[0]["id"], json!(expected_turn.0));
        assert!(
            items[0]["body"]
                .as_str()
                .unwrap_or_default()
                .contains(expected_text)
        );
    }

    ui2.close().await;
    server2.shutdown().await;
    state2.shutdown_storage().await;
}
