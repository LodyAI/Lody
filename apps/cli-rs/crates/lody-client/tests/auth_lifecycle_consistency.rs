use async_trait::async_trait;
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientHostBridge, ClientReply, ClientStartConfig,
    LodyClientPort, LodyClientRuntime, PlaintextStubE2eeEngine,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_ports::{
    AuthMethodDescriptor, ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId,
    PortErrorKind, PortResult, StreamsSyncToken, UserId, VirtualClock, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, EngineIdentity, FlockReadPage, RpcResult, ServerMessage, TxId,
    WireValue, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream, duplex};
use tokio::sync::{Notify, mpsc, watch};

type PauseArm = (Arc<Notify>, Arc<Notify>);

struct ControllableHostBridge {
    connected: AtomicBool,
    token: Mutex<Option<String>>,
    auth_calls: AtomicUsize,
    fail_on_auth_call: AtomicBool,
}

impl ControllableHostBridge {
    fn new(connected: bool, token: Option<&str>) -> Self {
        Self {
            connected: AtomicBool::new(connected),
            token: Mutex::new(token.map(ToOwned::to_owned)),
            auth_calls: AtomicUsize::new(0),
            fail_on_auth_call: AtomicBool::new(false),
        }
    }

    fn set_token(&self, token: Option<&str>) {
        *self.token.lock() = token.map(ToOwned::to_owned);
    }

    fn set_connected(&self, connected: bool) {
        self.connected.store(connected, Ordering::SeqCst);
    }
}

#[async_trait]
impl ClientHostBridge for ControllableHostBridge {
    fn is_host_connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }

    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        self.auth_calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_on_auth_call.load(Ordering::SeqCst) {
            return Err(lody_ports::PortError::new(
                PortErrorKind::Timeout,
                "unexpected reverse host/auth-token callback during startup",
            ));
        }
        Ok(self.token.lock().clone())
    }
}

struct ControllableAuthAccess {
    bearer_token: RwLock<Option<String>>,
    verify_pause: Mutex<Option<(String, PauseArm)>>,
    current_user_pause: Mutex<Option<PauseArm>>,
}

impl ControllableAuthAccess {
    fn new(initial_token: Option<&str>) -> Self {
        Self {
            bearer_token: RwLock::new(initial_token.map(ToOwned::to_owned)),
            verify_pause: Mutex::new(None),
            current_user_pause: Mutex::new(None),
        }
    }

    fn user_for_token(tok: &str) -> Option<UserId> {
        match tok {
            "tok-alpha" => Some(UserId("acct-alpha".to_string())),
            "tok-beta" => Some(UserId("acct-beta".to_string())),
            "tok-gamma" => Some(UserId("acct-gamma".to_string())),
            _ => None,
        }
    }

    fn arm_verify_pause(&self, token: &str) -> (Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        *self.verify_pause.lock() = Some((
            token.to_string(),
            (Arc::clone(&entered), Arc::clone(&release)),
        ));
        (entered, release)
    }

    fn arm_current_user_pause(&self) -> (Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        *self.current_user_pause.lock() = Some((Arc::clone(&entered), Arc::clone(&release)));
        (entered, release)
    }
}

#[async_trait]
impl AuthAndAccessPort for ControllableAuthAccess {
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
        let arm = self.current_user_pause.lock().take();
        if let Some((entered, release)) = arm {
            entered.notify_one();
            release.notified().await;
        }
        Ok(self
            .bearer_token
            .read()
            .as_deref()
            .and_then(Self::user_for_token))
    }

    fn has_local_auth_credential(&self) -> Option<bool> {
        Some(
            self.bearer_token
                .read()
                .as_deref()
                .is_some_and(|t| !t.trim().is_empty()),
        )
    }

    async fn verify_bearer_user_id(&self, bearer_token: &str) -> PortResult<Option<UserId>> {
        let arm = {
            let mut guard = self.verify_pause.lock();
            if guard
                .as_ref()
                .is_some_and(|(expected, _)| expected == bearer_token)
            {
                guard.take().map(|(_, pair)| pair)
            } else {
                None
            }
        };
        if let Some((entered, release)) = arm {
            entered.notify_one();
            release.notified().await;
        }
        Ok(Self::user_for_token(bearer_token))
    }

    fn local_auth_credential_digest(&self) -> Option<Option<[u8; 32]>> {
        Some(
            self.bearer_token
                .read()
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| Sha256::digest(s.as_bytes()).into()),
        )
    }

    fn sync_bearer_token(&self, bearer_token: Option<&str>) -> bool {
        *self.bearer_token.write() = bearer_token
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        true
    }
}

struct ControllableStreamsTokens {
    calls: AtomicUsize,
    bearer_pause: Mutex<Option<(String, PauseArm)>>,
    standalone_pause: Mutex<Option<PauseArm>>,
}

impl ControllableStreamsTokens {
    fn new() -> Self {
        Self {
            calls: AtomicUsize::new(0),
            bearer_pause: Mutex::new(None),
            standalone_pause: Mutex::new(None),
        }
    }

    fn arm_bearer_pause(&self, expected_bearer: &str) -> (Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        *self.bearer_pause.lock() = Some((
            expected_bearer.to_string(),
            (Arc::clone(&entered), Arc::clone(&release)),
        ));
        (entered, release)
    }

    fn arm_standalone_pause(&self) -> (Arc<Notify>, Arc<Notify>) {
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        *self.standalone_pause.lock() = Some((Arc::clone(&entered), Arc::clone(&release)));
        (entered, release)
    }
}

#[async_trait]
impl StreamsTokenPort for ControllableStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        let arm = self.standalone_pause.lock().take();
        if let Some((entered, release)) = arm {
            entered.notify_one();
            release.notified().await;
        }
        let seq = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(StreamsSyncToken {
            token: format!("streams-standalone-{}-{seq}", workspace_id.0),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: 1_760_060_000_000,
        })
    }

    async fn mint_streams_sync_token_with_bearer(
        &self,
        workspace_id: &WorkspaceId,
        bearer_token: &str,
    ) -> PortResult<StreamsSyncToken> {
        let arm = {
            let mut guard = self.bearer_pause.lock();
            if guard
                .as_ref()
                .is_some_and(|(expected, _)| expected == bearer_token)
            {
                guard.take().map(|(_, pair)| pair)
            } else {
                None
            }
        };
        if let Some((entered, release)) = arm {
            entered.notify_one();
            release.notified().await;
        }
        let seq = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        Ok(StreamsSyncToken {
            token: format!("streams-for-{bearer_token}-{}-{seq}", workspace_id.0),
            sync_url: "https://streams.invalid".to_string(),
            expires_at_epoch_ms: 1_760_060_000_000,
        })
    }
}

struct ControllableBackend {
    profile: ServerProfile,
    auth: ControllableAuthAccess,
    streams: ControllableStreamsTokens,
}

impl ControllableBackend {
    fn new(profile: ServerProfile, initial_token: Option<&str>) -> Self {
        Self {
            profile,
            auth: ControllableAuthAccess::new(initial_token),
            streams: ControllableStreamsTokens::new(),
        }
    }
}

impl LodyControlBackend for ControllableBackend {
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

fn profile_for(server_id: &str) -> ServerProfile {
    ServerProfile {
        server_id: ServerId::new(server_id).expect("valid server id"),
        server_origin: "https://api.lody.invalid".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: format!("inst-{server_id}"),
            control_api_url: "https://api.lody.invalid/api".to_string(),
            auth_issuer_url: "https://api.lody.invalid".to_string(),
            site_origin: Some("https://lody.invalid".to_string()),
            auth_methods: vec![AuthMethodDescriptor::BrowserTokenExchange],
            streams_sync_url: Some("https://streams.invalid".to_string()),
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    }
}

struct WireState {
    tx: u64,
    sub: u64,
    outbound_tx: mpsc::UnboundedSender<ServerMessage>,
    auth_replies: VecDeque<ClientRequest>,
    auth_reply_notify: watch::Sender<u64>,
}

impl WireState {
    fn send_server_msg(&self, msg: ServerMessage) {
        drop(self.outbound_tx.send(msg));
    }
}

fn spawn_wire_server() -> (Arc<RepoClient>, Arc<Mutex<WireState>>) {
    let (client_io, server_io) = duplex(512 * 1024);
    let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<ServerMessage>();
    let (auth_reply_notify, _) = watch::channel(0u64);
    let state = Arc::new(Mutex::new(WireState {
        tx: 1,
        sub: 10,
        outbound_tx: outbound_tx.clone(),
        auth_replies: VecDeque::new(),
        auth_reply_notify,
    }));

    let state_bg = Arc::clone(&state);
    let tx_bg = outbound_tx.clone();
    tokio::spawn(async move {
        let (mut reader, mut writer): (
            tokio::io::ReadHalf<DuplexStream>,
            tokio::io::WriteHalf<DuplexStream>,
        ) = tokio::io::split(server_io);

        let writer_task = tokio::spawn(async move {
            while let Some(msg) = outbound_rx.recv().await {
                if let Ok(frame) = encode_length_prefixed(&msg) {
                    if writer.write_all(&frame).await.is_err() {
                        break;
                    }
                    if writer.flush().await.is_err() {
                        break;
                    }
                }
            }
        });

        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                continue;
            };
            let req_id = env.req_id;
            let maybe_data = {
                let mut g = state_bg.lock();
                g.tx += 1;
                let tx = TxId(g.tx);
                match env.request {
                    ClientRequest::AuthTokenReply { .. } => {
                        g.auth_replies.push_back(env.request);
                        let next = g.auth_reply_notify.borrow().saturating_add(1);
                        _ = g.auth_reply_notify.send(next);
                        None
                    }
                    ClientRequest::EngineInfo => Some(RpcResult::EngineInfo {
                        identity: EngineIdentity {
                            protocol_version: 1,
                            version: "test".to_string(),
                            build: "test".to_string(),
                            capabilities: Vec::new(),
                        },
                    }),
                    ClientRequest::ConfigureRemote { .. }
                    | ClientRequest::RegisterAuthProvider { .. }
                    | ClientRequest::CreateRoom { .. }
                    | ClientRequest::Unsubscribe { .. } => Some(RpcResult::Ack {
                        tx_id: tx,
                        room_tx_id: tx,
                    }),
                    ClientRequest::SyncNamespace { .. } | ClientRequest::SyncRooms { .. } => {
                        Some(RpcResult::SyncReport {
                            tx_id: tx,
                            pushed_frames: 0,
                            pulled_frames: 0,
                            blocked_rooms: 0,
                        })
                    }
                    ClientRequest::FlockScanPage { .. } => Some(RpcResult::FlockPage {
                        tx_id: tx,
                        room_tx_id: tx,
                        page: FlockReadPage {
                            entries: Vec::new(),
                            cursor: None,
                            eof: true,
                            examined_rows: 0,
                            examined_bytes: 0,
                        },
                    }),
                    ClientRequest::FlockSubscribeChanges { .. } => {
                        g.sub += 1;
                        let sub_id = g.sub;
                        Some(RpcResult::Subscribed {
                            sub_id,
                            tx_id: tx,
                            room_tx_id: tx,
                            snapshot: WireValue::default(),
                        })
                    }
                    ClientRequest::DocSubscribeUpdates { .. }
                    | ClientRequest::DocSubscribePaths { .. }
                    | ClientRequest::RoostSubscribe { .. } => {
                        g.sub += 1;
                        let sub_id = g.sub;
                        Some(RpcResult::Subscribed {
                            sub_id,
                            tx_id: tx,
                            room_tx_id: tx,
                            snapshot: WireValue::default(),
                        })
                    }
                    other => {
                        drop(other);
                        Some(RpcResult::Ack {
                            tx_id: tx,
                            room_tx_id: tx,
                        })
                    }
                }
            };
            if let Some(data) = maybe_data {
                drop(tx_bg.send(ServerMessage::Ok { req_id, data }));
            }
        }
        writer_task.abort();
    });

    let repo_client = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    (repo_client, state)
}

async fn wait_for_auth_reply(
    wire: &Arc<Mutex<WireState>>,
) -> (u64, Option<String>, Option<String>, Option<u64>) {
    let mut rx = wire.lock().auth_reply_notify.subscribe();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(ClientRequest::AuthTokenReply {
                auth_id,
                token,
                error,
                expires_in_ms,
            }) = wire.lock().auth_replies.pop_front()
            {
                return (auth_id, token, error, expires_in_ms);
            }
            rx.changed().await.expect("auth reply channel open");
        }
    })
    .await
    .expect("timed out waiting for AuthTokenReply")
}

async fn auth_json(runtime: &LodyClientRuntime, action: &str) -> PortResult<Value> {
    let ClientReply::Json { data, .. } = runtime
        .execute(ClientCommand::Auth {
            action: action.to_string(),
            payload: json!({}),
        })
        .await?
    else {
        panic!("expected json reply from auth command '{action}'");
    };
    Ok(data)
}

#[tokio::test]
async fn connected_auth_queries_discard_late_result_on_switch_signout_and_restart() {
    let (repo_client, _wire) = spawn_wire_server();
    let backend = Arc::new(ControllableBackend::new(
        profile_for("srv-1"),
        Some("tok-alpha"),
    ));
    let host_bridge = Arc::new(ControllableHostBridge::new(true, Some("tok-alpha")));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));

    let rt = Arc::new(LodyClientRuntime::with_plaintext_stub(
        repo_client,
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
        clock,
    ));
    rt.start(ClientStartConfig {
        server_profile: profile_for("srv-1"),
        base_data_dir: PathBuf::from("/tmp/lody-auth-live-connected"),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start connected runtime");

    // 1. Account switch while `current_user` AND `current_token_status` are in flight.
    let (ent_user, rel_user) = backend.auth.arm_verify_pause("tok-alpha");
    let rt_u = Arc::clone(&rt);
    let in_flight_user = tokio::spawn(async move { auth_json(&rt_u, "current_user").await });
    ent_user.notified().await;

    host_bridge.set_token(Some("tok-beta"));
    rel_user.notify_one();
    let stale_user_err = in_flight_user
        .await
        .expect("join user")
        .expect_err("stale current_user after account switch must be rejected");
    assert_eq!(stale_user_err.kind, PortErrorKind::Unauthorized);

    let (ent_status, rel_status) = backend.auth.arm_verify_pause("tok-beta");
    let rt_s = Arc::clone(&rt);
    let in_flight_status =
        tokio::spawn(async move { auth_json(&rt_s, "current_token_status").await });
    ent_status.notified().await;

    host_bridge.set_token(Some("tok-gamma"));
    rel_status.notify_one();
    let stale_status_err = in_flight_status
        .await
        .expect("join status")
        .expect_err("stale current_token_status after account switch must be rejected");
    assert_eq!(stale_status_err.kind, PortErrorKind::Unauthorized);

    // 2. Host sign-out while in flight -> discards late user result; subsequent query shows logged out.
    let (ent_out, rel_out) = backend.auth.arm_verify_pause("tok-gamma");
    let rt_out = Arc::clone(&rt);
    let in_flight_out = tokio::spawn(async move { auth_json(&rt_out, "current_user").await });
    ent_out.notified().await;

    host_bridge.set_token(None);
    rel_out.notify_one();
    let stale_out_err = in_flight_out
        .await
        .expect("join out")
        .expect_err("stale current_user after sign-out must be rejected");
    assert_eq!(stale_out_err.kind, PortErrorKind::Unauthorized);

    let logged_out_status = auth_json(&rt, "current_token_status")
        .await
        .expect("signed-out current_token_status must not be blocked");
    assert_eq!(logged_out_status["authenticated"], false);
    assert!(logged_out_status["userId"].is_null());

    // 3. In-flight across `stop() -> start()` even when host keeps same token -> discards stale call.
    host_bridge.set_token(Some("tok-beta"));
    let (ent_rst, rel_rst) = backend.auth.arm_verify_pause("tok-beta");
    let rt_rst = Arc::clone(&rt);
    let in_flight_rst = tokio::spawn(async move { auth_json(&rt_rst, "current_user").await });
    ent_rst.notified().await;

    rt.stop().await.expect("stop");
    rt.start(ClientStartConfig {
        server_profile: profile_for("srv-1"),
        base_data_dir: PathBuf::from("/tmp/lody-auth-live-connected"),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("restart");
    rel_rst.notify_one();

    let stale_rst_err = in_flight_rst
        .await
        .expect("join restart")
        .expect_err("in-flight current_user across stop/start must be rejected");
    assert_eq!(stale_rst_err.kind, PortErrorKind::Unauthorized);

    // 4. Same-account normal work + `set_active` workspace switch keep working cleanly.
    let ws_plain = WorkspaceId("ws-auth-plain".to_string());
    drop(
        rt.execute(ClientCommand::Workspace {
            action: "pin_security_mode".to_string(),
            workspace_id: Some(ws_plain.clone()),
            payload: json!({ "mode": "plaintext" }),
        })
        .await
        .expect("pin plaintext"),
    );
    let (ent_same, rel_same) = backend.auth.arm_verify_pause("tok-beta");
    let rt_same = Arc::clone(&rt);
    let in_flight_same = tokio::spawn(async move { auth_json(&rt_same, "current_user").await });
    ent_same.notified().await;
    for _ in 0..300 {
        drop(
            rt.execute(ClientCommand::Workspace {
                action: "pin_security_mode".to_string(),
                workspace_id: Some(ws_plain.clone()),
                payload: json!({ "mode": "plaintext" }),
            })
            .await
            .expect("ordinary event burst must not lag-fence auth status"),
        );
    }
    rt.set_active(Some(ws_plain)).await.expect("set_active");
    rel_same.notify_one();

    let ok_user = in_flight_same
        .await
        .expect("join same")
        .expect("same-account query across set_active must succeed");
    assert_eq!(ok_user["userId"], "acct-beta");
    let ok_status = auth_json(&rt, "current_token_status")
        .await
        .expect("same-account status");
    assert_eq!(ok_status["authenticated"], true);
    assert_eq!(ok_status["userId"], "acct-beta");
}

#[tokio::test]
async fn standalone_auth_queries_preserve_signed_out_and_discard_on_switch_or_restart() {
    let (repo_client, _wire) = spawn_wire_server();
    let backend = Arc::new(ControllableBackend::new(profile_for("srv-sa"), None));
    let host_bridge = Arc::new(ControllableHostBridge::new(false, None));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));

    let rt = Arc::new(LodyClientRuntime::with_plaintext_stub(
        repo_client,
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
        clock,
    ));
    rt.start(ClientStartConfig {
        server_profile: profile_for("srv-sa"),
        base_data_dir: PathBuf::from("/tmp/lody-auth-live-sa"),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start standalone");

    // Signed-out standalone status display works cleanly.
    let signed_out = auth_json(&rt, "current_token_status")
        .await
        .expect("standalone signed-out status");
    assert_eq!(signed_out["authenticated"], false);
    assert!(signed_out["userId"].is_null());

    // Signed-in standalone normal query succeeds.
    assert!(backend.auth.sync_bearer_token(Some("tok-alpha")));
    let alpha_status = auth_json(&rt, "current_token_status")
        .await
        .expect("standalone signed-in status");
    assert_eq!(alpha_status["authenticated"], true);
    assert_eq!(alpha_status["userId"], "acct-alpha");

    // In-flight standalone `current_user` discards late result when local credential changes.
    let (ent_cred, rel_cred) = backend.auth.arm_current_user_pause();
    let rt_c = Arc::clone(&rt);
    let in_flight_c = tokio::spawn(async move { auth_json(&rt_c, "current_user").await });
    ent_cred.notified().await;

    assert!(backend.auth.sync_bearer_token(Some("tok-beta")));
    rel_cred.notify_one();
    let err_cred = in_flight_c
        .await
        .expect("join cred")
        .expect_err("standalone in-flight query across credential switch must be rejected");
    assert_eq!(err_cred.kind, PortErrorKind::Unauthorized);

    // In-flight standalone `current_user_id` across `stop() -> start()` discards late result.
    let (ent_stop, rel_stop) = backend.auth.arm_current_user_pause();
    let rt_s = Arc::clone(&rt);
    let in_flight_s = tokio::spawn(async move { auth_json(&rt_s, "current_token_status").await });
    ent_stop.notified().await;

    rt.stop().await.expect("stop sa");
    rt.start(ClientStartConfig {
        server_profile: profile_for("srv-sa"),
        base_data_dir: PathBuf::from("/tmp/lody-auth-live-sa"),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("restart sa");
    rel_stop.notify_one();

    let err_stop = in_flight_s
        .await
        .expect("join stop")
        .expect_err("standalone in-flight status across restart must be rejected");
    assert_eq!(err_stop.kind, PortErrorKind::Unauthorized);

    let fresh_sa = auth_json(&rt, "current_user")
        .await
        .expect("post-restart standalone query succeeds");
    assert_eq!(fresh_sa["userId"], "acct-beta");
}

#[tokio::test]
async fn plaintext_fetch_token_discards_late_grant_on_switch_signout_and_mode_without_deadlock() {
    let (repo_client, wire) = spawn_wire_server();
    let backend = Arc::new(ControllableBackend::new(
        profile_for("srv-sync"),
        Some("tok-alpha"),
    ));
    let host_bridge = Arc::new(ControllableHostBridge::new(true, Some("tok-alpha")));
    // Fail if startup triggers synchronous reverse callback to `current_auth_token`.
    host_bridge.fail_on_auth_call.store(true, Ordering::SeqCst);
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let stub_e2ee = Arc::new(PlaintextStubE2eeEngine::new());
    let ws = WorkspaceId("ws-plain-sync".to_string());
    stub_e2ee
        .verify_and_pin_mode(&ws, &WorkspaceSecurityMode::Plaintext)
        .expect("pin plaintext before start");

    let rt = Arc::new(LodyClientRuntime::new(
        repo_client,
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>,
        Arc::clone(&stub_e2ee) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));

    tokio::time::timeout(
        Duration::from_secs(2),
        rt.start(ClientStartConfig {
            server_profile: profile_for("srv-sync"),
            base_data_dir: PathBuf::from("/tmp/lody-auth-live-sync"),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        }),
    )
    .await
    .expect("start with plaintext initial_workspace_id must not deadlock")
    .expect("start succeeds");
    assert_eq!(
        host_bridge.auth_calls.load(Ordering::SeqCst),
        0,
        "startup must not perform reverse host/auth-token RPC"
    );
    host_bridge.fail_on_auth_call.store(false, Ordering::SeqCst);

    // 1. Connected host switches account (`tok-alpha -> tok-beta`) while plaintext mint is in flight.
    let (ent_sw, rel_sw) = backend.streams.arm_bearer_pause("tok-alpha");
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 301,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    ent_sw.notified().await;
    host_bridge.set_token(Some("tok-beta"));
    rel_sw.notify_one();

    let (auth_id, tok, err, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id, 301);
    assert!(
        tok.is_none() && err.is_some(),
        "stale plaintext sync token after account switch must be discarded"
    );

    // Same-account B sync succeeds normally without interference.
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 302,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    let (auth_id2, tok2, err2, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id2, 302);
    assert!(err2.is_none());
    assert!(
        tok2.as_deref()
            .is_some_and(|t| t.starts_with("streams-for-tok-beta-ws-plain-sync-"))
    );

    // 2. Host signs out (`tok-beta -> None`) while plaintext mint is in flight -> discards late grant.
    let (ent_so, rel_so) = backend.streams.arm_bearer_pause("tok-beta");
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 303,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    ent_so.notified().await;
    host_bridge.set_token(None);
    rel_so.notify_one();

    let (auth_id3, tok3, err3, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id3, 303);
    assert!(
        tok3.is_none() && err3.is_some(),
        "stale plaintext sync token after host sign-out must be discarded"
    );

    // 3. Profile switch (`start` with another serverId) while plaintext mint is in flight -> discarded.
    host_bridge.set_token(Some("tok-beta"));
    let (ent_prof, rel_prof) = backend.streams.arm_bearer_pause("tok-beta");
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 304,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    ent_prof.notified().await;
    rt.stop().await.expect("stop");
    rt.start(ClientStartConfig {
        server_profile: profile_for("srv-sync-2"),
        base_data_dir: PathBuf::from("/tmp/lody-auth-live-sync"),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start switched profile");
    rel_prof.notify_one();

    let (auth_id4, tok4, err4, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id4, 304);
    assert!(
        tok4.is_none() && err4.is_some(),
        "stale plaintext sync token across server_id switch must be discarded"
    );

    // 3b. Same-server same-token stop/start into `read_only_offline=true` while mint is in flight -> discarded!
    let (ent_off, rel_off) = backend.streams.arm_bearer_pause("tok-beta");
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 308,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    ent_off.notified().await;
    rt.stop().await.expect("stop for offline switch");
    rt.start(ClientStartConfig {
        server_profile: profile_for("srv-sync-2"),
        base_data_dir: PathBuf::from("/tmp/lody-auth-live-sync"),
        initial_workspace_id: None,
        read_only_offline: true,
    })
    .await
    .expect("restart read_only_offline with same server and token");
    rel_off.notify_one();

    let (auth_id8, tok8, err8, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id8, 308);
    assert!(
        tok8.is_none() && err8.is_some(),
        "stale plaintext sync token across same-server/same-token switch to offline must be discarded"
    );

    // Restore online cleanly before standalone test step 5.
    rt.stop().await.expect("stop offline");
    rt.start(ClientStartConfig {
        server_profile: profile_for("srv-sync-2"),
        base_data_dir: PathBuf::from("/tmp/lody-auth-live-sync"),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("restore online");

    // 4. Host disconnect (`connected: true -> false`) while plaintext mint is in flight -> discarded.
    let (ent_disc, rel_disc) = backend.streams.arm_bearer_pause("tok-beta");
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 305,
        namespace: ws.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    ent_disc.notified().await;
    host_bridge.set_connected(false);
    rel_disc.notify_one();

    let (auth_id5, tok5, err5, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id5, 305);
    assert!(
        tok5.is_none() && err5.is_some(),
        "in-flight connected plaintext grant must be rejected after host disconnect"
    );

    // 5. Explicit standalone re-initialization (`stop() -> start(...)` with `is_host_connected == false`):
    // registers auth provider for `ws_sa`, accepts `306`, and discards `307` on local credential switch.
    rt.stop().await.expect("stop after host disconnect");
    let ws_sa = WorkspaceId("ws-plain-sa".to_string());
    host_bridge.set_connected(false);
    assert!(backend.auth.sync_bearer_token(Some("tok-alpha")));
    stub_e2ee
        .verify_and_pin_mode(&ws_sa, &WorkspaceSecurityMode::Plaintext)
        .expect("pin standalone plaintext");
    rt.start(ClientStartConfig {
        server_profile: profile_for("srv-sync-sa"),
        base_data_dir: PathBuf::from("/tmp/lody-auth-live-sync"),
        initial_workspace_id: Some(ws_sa.clone()),
        read_only_offline: false,
    })
    .await
    .expect("start standalone runtime");

    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 306,
        namespace: ws_sa.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    let (auth_id6, tok6, err6, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id6, 306);
    assert!(err6.is_none() && tok6.is_some());

    let (ent_sa, rel_sa) = backend.streams.arm_standalone_pause();
    wire.lock().send_server_msg(ServerMessage::AuthTokenReq {
        auth_id: 307,
        namespace: ws_sa.0.clone(),
        remote_id: "origin".to_string(),
        rejected_token: None,
    });
    ent_sa.notified().await;
    assert!(backend.auth.sync_bearer_token(Some("tok-gamma")));
    rel_sa.notify_one();

    let (auth_id7, tok7, err7, _) = wait_for_auth_reply(&wire).await;
    assert_eq!(auth_id7, 307);
    assert!(
        tok7.is_none() && err7.is_some(),
        "standalone plaintext sync token after credential switch must be discarded"
    );
}
