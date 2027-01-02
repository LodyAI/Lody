#![expect(clippy::disallowed_methods, reason = "test helper task")]
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_backend::cloud_link::{
    AuthState, SecretString, StreamBackoff, TokenSnapshot, WorkspaceCloudLink,
    WorkspaceTokenRefresher,
};
use lody_backend::convex_client::LoroStreamsAuthToken;
use lody_backend::{
    CloudEnvConfig, CloudSyncBridge, ControlBackendPortAdapter, ConvexControlBackend,
    clear_server_profile, discover_server_profile_blocking, load_server_profile,
    save_server_profile,
};
use lody_ports::{
    BackendNetworkPolicy, BackendPort, ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom,
    DataPlaneSyncPort, DataPlaneSyncResult, EntitlementStatus, LocalMachineRegistration,
    LoroMetaSessionInfo, MachineAccessCheck, MachineAccessDecision, MachineId, PortError,
    PortErrorKind, PortResult, RemoteSyncContext, SequentialIdGenerator, SessionId, UserId,
    VirtualClock, WorkspaceId,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

#[path = "support/fake_rooms.rs"]
mod fake_rooms;
use fake_rooms::FakeRooms;

#[derive(Clone)]
struct MockControlServerState {
    expected_token: String,
    origin: String,
}

async fn well_known_handler(State(st): State<Arc<MockControlServerState>>) -> Json<Value> {
    Json(json!({
        "schemaVersion": 1,
        "instanceId": "inst_local_test",
        "controlApiUrl": st.origin,
        "authIssuerUrl": st.origin,
        "siteOrigin": st.origin,
        "authMethods": [{ "kind": "browser_token_exchange" }],
        "streamsSyncUrl": format!("{}/sync", st.origin),
        "blobServiceUrl": null,
        "artifactMirrorUrl": format!("{}/artifacts", st.origin),
        "previewTunnelUrl": null,
        "irohRelays": null,
        "capabilities": {
            "features": {
                "capabilities": ["cloudSync", "billing"]
            },
            "rpcSecretV2": true
        }
    }))
}

#[derive(Deserialize)]
struct ConvexCallBody {
    path: String,
    args: Value,
}

fn check_cli_token(token: &str, expected: &str) -> Result<(), Value> {
    if token == expected {
        Ok(())
    } else if token == "forbidden-tok" {
        Err(json!({ "status": "error", "errorMessage": "forbidden: machine access denied" }))
    } else {
        Err(json!({ "status": "error", "errorMessage": "unauthorized: invalid token" }))
    }
}

async fn convex_query_handler(
    State(st): State<Arc<MockControlServerState>>,
    Json(body): Json<ConvexCallBody>,
) -> Json<Value> {
    let token = body
        .args
        .get("cliToken")
        .or_else(|| body.args.get("token"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if let Err(err) = check_cli_token(token, &st.expected_token) {
        return Json(err);
    }
    let val = match body.path.as_str() {
        "machines:canUseMachineFromCliToken" => json!({ "allowed": true }),
        "deviceAuth:listMyWorkspacesForCliToken" => json!({
            "valid": true,
            "userId": "user_1",
            "workspaces": []
        }),
        "deviceAuth:getWorkspaceBillingEntitlementForCliToken" => json!({
            "valid": true,
            "checkoutPending": true
        }),
        _ => json!(null),
    };
    Json(json!({ "status": "success", "value": val }))
}

async fn convex_mutation_handler(
    State(st): State<Arc<MockControlServerState>>,
    Json(body): Json<ConvexCallBody>,
) -> Json<Value> {
    let token = body
        .args
        .get("cliToken")
        .or_else(|| body.args.get("token"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if let Err(err) = check_cli_token(token, &st.expected_token) {
        return Json(err);
    }
    Json(json!({
        "status": "success",
        "value": { "success": true, "existing": false, "sharedWithTeam": false }
    }))
}

async fn streams_token_handler(
    State(st): State<Arc<MockControlServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if auth == format!("Bearer {}", st.expected_token) {
        Ok(Json(json!({
            "token": "sync_tok_live",
            "gatewayBaseUrl": format!("{}/sync", st.origin),
            "expiresIn": 300
        })))
    } else {
        Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid bearer token" })),
        ))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_control_plane_discovers_server_profile_persists_atomically_and_maps_auth_status() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let state = Arc::new(MockControlServerState {
        expected_token: "valid-tok".to_string(),
        origin: origin.clone(),
    });
    let app = Router::new()
        .route("/.well-known/lody-configuration", get(well_known_handler))
        .route("/api/query", post(convex_query_handler))
        .route("/api/mutation", post(convex_mutation_handler))
        .route("/api/loro-streams/token", post(streams_token_handler))
        .with_state(state);

    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let origin_for_blocking = origin.clone();
    let temp = tempfile::tempdir().unwrap();
    let base_dir = temp.path().to_path_buf();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));

    tokio::task::spawn_blocking(move || {
        let profile =
            discover_server_profile_blocking(&origin_for_blocking, BackendNetworkPolicy::default())
                .expect("discover profile");
        assert_eq!(profile.server_origin, origin_for_blocking);
        assert_eq!(profile.discovery.control_api_url, origin_for_blocking);
        assert!(profile.discovery.artifact_mirror_url.is_some());

        save_server_profile(&base_dir, &profile).expect("save server profile");
        assert!(base_dir.join("server-profile.json").exists());
        let loaded = load_server_profile(&base_dir)
            .expect("load profile")
            .expect("present");
        assert_eq!(loaded, profile);
        assert_eq!(
            profile.scoped_data_dir(&base_dir),
            base_dir.join("servers").join(profile.server_id.as_str())
        );

        let check = MachineAccessCheck {
            workspace_id: WorkspaceId("ws_1".to_string()),
            requester_user_id: UserId("user_1".to_string()),
            machine_id: Some(MachineId("m_1".to_string())),
            local_project_id: None,
        };

        let unauth_ctrl =
            ConvexControlBackend::from_profile(profile.clone(), None, Arc::clone(&clock) as _)
                .unwrap();
        let unauth_backend = ControlBackendPortAdapter::new(Arc::new(unauth_ctrl));
        let unauth_err = unauth_backend
            .control_plane()
            .verify_machine_access(&check)
            .unwrap_err();
        assert_eq!(unauth_err.kind, PortErrorKind::Unauthorized);

        let forbidden_ctrl = ConvexControlBackend::from_profile(
            profile.clone(),
            Some("forbidden-tok".to_string()),
            Arc::clone(&clock) as _,
        )
        .unwrap();
        let forbidden_backend = ControlBackendPortAdapter::new(Arc::new(forbidden_ctrl));
        let forbidden_err = forbidden_backend
            .control_plane()
            .verify_machine_access(&check)
            .unwrap_err();
        assert_eq!(forbidden_err.kind, PortErrorKind::Forbidden);
        assert!(!forbidden_err.disposition.is_auth_revoked());

        let authed_ctrl = ConvexControlBackend::from_profile(
            profile,
            Some("valid-tok".to_string()),
            Arc::clone(&clock) as _,
        )
        .unwrap();
        let authed_backend = ControlBackendPortAdapter::new(Arc::new(authed_ctrl));
        let cp = authed_backend.control_plane();
        let decision = cp
            .verify_machine_access(&check)
            .expect("verify machine access");
        assert_eq!(decision, MachineAccessDecision::Allowed);

        cp.register_machine(
            &WorkspaceId("ws_1".to_string()),
            &MachineId("m_1".to_string()),
        )
        .expect("register machine");

        let sync = cp
            .mint_streams_sync_token(&WorkspaceId("ws_1".to_string()))
            .expect("mint sync token");
        assert_eq!(sync.token, "sync_tok_live");

        // Entitlement delegates to real backend rather than hardcoding EntitlementStatus::Active.
        let ent = authed_backend
            .entitlement()
            .expect("billing enabled")
            .workspace_entitlement(&WorkspaceId("ws_1".to_string()))
            .expect("entitlement");
        assert!(matches!(ent, EntitlementStatus::GracePeriod { .. }));

        let allowed = cp
            .verify_session_history_read(
                &WorkspaceId("ws_1".to_string()),
                &MachineId("m_1".to_string()),
                &SessionId("sess_1".to_string()),
                "req_tok_1",
            )
            .expect("verify history read");
        assert!(allowed);

        assert!(clear_server_profile(&base_dir).expect("clear profile"));
        assert!(!clear_server_profile(&base_dir).expect("clear twice"));
    })
    .await
    .unwrap();

    server.abort();
}

#[test]
fn secret_string_redacts_debug_and_display() {
    let secret = SecretString::new("super-secret-jwt-token");
    assert_eq!(format!("{secret:?}"), "***");
    assert_eq!(format!("{secret}"), "***");
    assert_eq!(secret.expose_secret(), "super-secret-jwt-token");
}

#[test]
fn stream_backoff_only_resets_after_30s_stable_connection() {
    let mut backoff = StreamBackoff::new(42);
    // Disconnects before HTTP open or < 30s must keep escalating attempt & never reset.
    let d1 = backoff.on_connection_closed(None, 1_000, None);
    assert_eq!(backoff.attempt(), 1);
    assert!(d1 <= Duration::from_millis(500));

    let d2 = backoff.on_connection_closed(Some(2_000), 31_999, None); // 29_999ms < 30_000ms
    assert_eq!(backoff.attempt(), 2);
    assert!(d2 <= Duration::from_millis(1_000));

    let d3 = backoff.on_connection_closed(Some(40_000), 69_000, None); // 29_000ms < 30_000ms
    assert_eq!(backoff.attempt(), 3);
    assert!(d3 <= Duration::from_millis(2_000));
    assert_eq!(backoff.current_cap_ms(), 4_000);

    // >= 30_000ms healthy live connection resets backoff to attempt 0 and applies jitter (`Y-05`).
    let reset_delay = backoff.on_connection_closed(Some(100_000), 130_000, None);
    assert_eq!(backoff.attempt(), 0);
    assert!(reset_delay <= Duration::from_millis(500));

    let mut jitter_samples = std::collections::BTreeSet::new();
    for seed in 1u64..=16 {
        let mut b = StreamBackoff::new(seed);
        let d = b.on_connection_closed(Some(1_000), 35_000, None);
        assert!(d <= Duration::from_millis(500));
        jitter_samples.insert(d.as_millis());
    }
    assert!(
        jitter_samples.len() > 1,
        "stable reconnect backoff must include jitter across seeds"
    );

    // `Retry-After` is capped at 300_000ms (300s) (`Y-05`).
    let capped_stable = backoff.on_connection_closed(Some(200_000), 240_000, Some(999_999));
    assert_eq!(capped_stable, Duration::from_millis(300_000));
    let capped_unstable = backoff.on_connection_closed(None, 241_000, Some(999_999));
    assert_eq!(capped_unstable, Duration::from_millis(300_000));
}

struct CountingRefresher {
    calls: AtomicU32,
    revoked: AtomicBool,
}

#[async_trait::async_trait]
impl WorkspaceTokenRefresher for CountingRefresher {
    async fn fetch_workspace_token(&self, _workspace_id: &str) -> PortResult<LoroStreamsAuthToken> {
        let count = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        if self.revoked.load(Ordering::SeqCst) {
            return Err(PortError::auth_revoked("workspace token revoked"));
        }
        Ok(LoroStreamsAuthToken {
            token: format!("tok_gen_{}", count + 1),
            gateway_base_url: "https://streams.test".to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_in_secs: 3_600,
        })
    }
}

/// For links whose tokens never need replacing.
fn no_refresher() -> std::sync::Weak<dyn WorkspaceTokenRefresher> {
    std::sync::Weak::<CountingRefresher>::new()
}

#[tokio::test]
async fn auth_cell_coalesces_n_concurrent_401s_and_revokes_on_second_401() {
    let clock = Arc::new(VirtualClock::new(1_000_000));
    let cancel = CancellationToken::new();
    let link = WorkspaceCloudLink::new(
        "ws_concurrent",
        TokenSnapshot {
            token: SecretString::new("tok_gen_1"),
            gateway_base_url: "https://streams.test".to_string(),
            generation: 1,
            exp_ms: 1_000_000 + 3_600_000,
        },
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &cancel,
        &FakeRooms::default(),
        no_refresher(),
    );
    let refresher = Arc::new(CountingRefresher {
        calls: AtomicU32::new(0),
        revoked: AtomicBool::new(false),
    });

    // N=8 concurrent 401 failures sharing generation=1 must trigger ONLY 1 token refresh.
    let mut handles = Vec::new();
    for _ in 0..8 {
        let cell = Arc::clone(&link.auth);
        let r = Arc::clone(&refresher);
        handles.push(tokio::spawn(async move {
            cell.on_unauthorized(1, "401", r.as_ref()).await
        }));
    }
    for h in handles {
        let snap = h.await.unwrap().expect("coalesced refresh succeeds");
        assert_eq!(snap.generation, 2);
        assert_eq!(snap.token.expose_secret(), "tok_gen_2");
    }
    assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);
    assert!(!link.cancel.is_cancelled());

    // A second 401 on the newly minted unverified generation=2 enters Revoked and cancels all streams.
    let err = link
        .auth
        .on_unauthorized(2, "still 401", refresher.as_ref())
        .await
        .unwrap_err();
    assert!(err.disposition.is_auth_revoked());
    assert!(link.auth.is_revoked());
    assert!(matches!(
        link.auth.state_snapshot(),
        AuthState::Revoked { .. }
    ));
    assert!(link.cancel.is_cancelled());
    // No extra refresh call was attempted once generation=2 failed 401 before succeeding.
    assert_eq!(refresher.calls.load(Ordering::SeqCst), 1);
}

struct MockCloudState {
    origin: String,
    active_token: parking_lot::Mutex<String>,
    token_expires_in_secs: AtomicU32,
    reject_all_tokens: AtomicBool,
    token_mint_count: AtomicU32,
    presence_posts_with_gen2: AtomicU32,
    presence_posts_total: AtomicU32,
    presence_sse_forbidden: AtomicBool,
    in_flight_http: AtomicU32,
    http_idle_tx: tokio::sync::watch::Sender<u32>,
    presence_total_tx: tokio::sync::watch::Sender<u32>,
    presence_gen2_tx: tokio::sync::watch::Sender<u32>,
    revoked_mint_tx: tokio::sync::watch::Sender<u32>,
    gen3_401_tx: tokio::sync::watch::Sender<u32>,
}

struct InFlightGuard<'a> {
    counter: &'a AtomicU32,
    idle_tx: &'a tokio::sync::watch::Sender<u32>,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        let prev = self.counter.fetch_sub(1, Ordering::SeqCst);
        if prev == 1 {
            let next = self.idle_tx.borrow().saturating_add(1);
            let _delivered = self.idle_tx.send(next).is_ok();
        }
    }
}

fn enter_http<'a>(
    counter: &'a AtomicU32,
    idle_tx: &'a tokio::sync::watch::Sender<u32>,
) -> InFlightGuard<'a> {
    counter.fetch_add(1, Ordering::SeqCst);
    InFlightGuard { counter, idle_tx }
}

#[derive(Deserialize)]
struct LiveQuery {
    live: Option<String>,
    ephemeral: Option<String>,
}

async fn mock_cloud_query(Json(body): Json<ConvexCallBody>) -> Json<Value> {
    let val = match body.path.as_str() {
        "deviceAuth:listMyWorkspacesForCliToken" => json!({
            "valid": true,
            "userId": "user_cloud_1",
            "workspaces": [{ "id": "ws_cloud_1", "name": "Cloud WS", "slug": "cloud", "role": "owner", "contentMode": "plaintext" }]
        }),
        _ => json!(null),
    };
    Json(json!({ "status": "success", "value": val }))
}

async fn mock_cloud_mutation() -> Json<Value> {
    Json(json!({
        "status": "success",
        "value": { "success": true, "existing": false, "sharedWithTeam": false }
    }))
}

async fn mock_cloud_time(State(st): State<Arc<MockCloudState>>) -> Json<Value> {
    let _ = &st.origin;
    Json(json!({ "serverTimeMs": 1_760_000_000_000u64 }))
}

async fn mock_cloud_mint_token(
    State(st): State<Arc<MockCloudState>>,
) -> Result<Json<Value>, StatusCode> {
    let _in_flight = enter_http(&st.in_flight_http, &st.http_idle_tx);
    let n = st.token_mint_count.fetch_add(1, Ordering::SeqCst) + 1;
    let tok = if n == 1 {
        "tok_gen1".to_string()
    } else {
        let next = format!("tok_gen{n}");
        *st.active_token.lock() = next.clone();
        next
    };
    if st.reject_all_tokens.load(Ordering::SeqCst) {
        let next_cnt = st.revoked_mint_tx.borrow().saturating_add(1);
        let _delivered = st.revoked_mint_tx.send(next_cnt).is_ok();
    }
    let expires_in = u64::from(st.token_expires_in_secs.load(Ordering::SeqCst));
    Ok(Json(json!({
        "token": tok,
        "gatewayBaseUrl": format!("{}/gw", st.origin),
        "expiresIn": expires_in
    })))
}

async fn mock_streams_get(
    State(st): State<Arc<MockCloudState>>,
    headers: HeaderMap,
    Query(q): Query<LiveQuery>,
) -> Result<(HeaderMap, String), StatusCode> {
    let _in_flight = enter_http(&st.in_flight_http, &st.http_idle_tx);
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let expected = st.active_token.lock().clone();
    if st.presence_sse_forbidden.load(Ordering::SeqCst)
        && q.ephemeral.as_deref() == Some("presence")
    {
        return Err(StatusCode::FORBIDDEN);
    }
    if st.reject_all_tokens.load(Ordering::SeqCst) || auth != format!("Bearer {expected}") {
        if st.reject_all_tokens.load(Ordering::SeqCst) && auth == "Bearer tok_gen3" {
            let next = st.gen3_401_tx.borrow().saturating_add(1);
            let _delivered = st.gen3_401_tx.send(next).is_ok();
        }
        return Err(StatusCode::UNAUTHORIZED);
    }
    if q.live.as_deref() == Some("sse") {
        let mut resp_headers = HeaderMap::new();
        resp_headers.insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/event-stream"),
        );
        // Immediately end after control frame or keep short SSE response so loop reconnects cleanly
        let body = if q.ephemeral.is_some() {
            ":ok\n\n".to_string()
        } else {
            "event: control\ndata: {\"streamNextOffset\":\"00000000000000000005\"}\n\n".to_string()
        };
        return Ok((resp_headers, body));
    }
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        "stream-next-offset",
        axum::http::HeaderValue::from_static("00000000000000000001"),
    );
    Ok((resp_headers, String::new()))
}

async fn mock_streams_post_or_put(
    State(st): State<Arc<MockCloudState>>,
    headers: HeaderMap,
    Query(q): Query<LiveQuery>,
) -> StatusCode {
    let _in_flight = enter_http(&st.in_flight_http, &st.http_idle_tx);
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let expected = st.active_token.lock().clone();
    if st.reject_all_tokens.load(Ordering::SeqCst) || auth != format!("Bearer {expected}") {
        if st.reject_all_tokens.load(Ordering::SeqCst) && auth == "Bearer tok_gen3" {
            let next = st.gen3_401_tx.borrow().saturating_add(1);
            let _delivered = st.gen3_401_tx.send(next).is_ok();
        }
        return StatusCode::UNAUTHORIZED;
    }
    if q.ephemeral.as_deref() == Some("presence") {
        let total = st.presence_posts_total.fetch_add(1, Ordering::SeqCst) + 1;
        let _delivered = st.presence_total_tx.send(total).is_ok();
        if auth != "Bearer tok_gen1" {
            let gen2 = st.presence_posts_with_gen2.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.presence_gen2_tx.send(gen2).is_ok();
        }
    }
    StatusCode::OK
}

struct StubSyncPort;

impl DataPlaneSyncPort for StubSyncPort {
    fn import_room_delta(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        _delta: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(Some("v1".to_string()))
    }

    fn export_room_delta(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        _have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            payload: None,
            server_version: Some("v1".to_string()),
        })
    }

    fn register_local_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _reg: &LocalMachineRegistration,
    ) -> PortResult<()> {
        Ok(())
    }

    fn encode_local_machine_presence(
        &self,
        machine_id: &str,
        _instance_id: &str,
        _now_ms: u64,
    ) -> PortResult<Option<String>> {
        Ok(Some(STANDARD.encode(format!("presence:{machine_id}"))))
    }

    fn encode_session_presence(
        &self,
        _machine_id: &str,
        _instance_id: &str,
        session_id: &str,
        _status: Option<&Value>,
        _now_ms: u64,
    ) -> PortResult<Option<String>> {
        Ok(Some(STANDARD.encode(format!("session:{session_id}"))))
    }

    fn list_machine_sessions_needing_dispatch(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
    ) -> PortResult<Vec<LoroMetaSessionInfo>> {
        Ok(Vec::new())
    }
}

struct NoopPushSink;

impl DataPlanePushSink for NoopPushSink {
    fn notify_room_updated(&self, _workspace_id: &str, _room: DataPlaneRoom) {}
    fn push_session_presence(
        &self,
        _workspace_id: &str,
        _session_id: &str,
        _status: Option<Value>,
    ) {
    }
}

struct NotifyingClock {
    inner: Arc<VirtualClock>,
    mono_tx: tokio::sync::watch::Sender<u32>,
}

impl NotifyingClock {
    fn new(epoch_ms: u64) -> (Arc<Self>, tokio::sync::watch::Receiver<u32>) {
        let (mono_tx, mono_rx) = tokio::sync::watch::channel(0u32);
        (
            Arc::new(Self {
                inner: Arc::new(VirtualClock::new(epoch_ms)),
                mono_tx,
            }),
            mono_rx,
        )
    }

    fn advance_ms(&self, delta_ms: u64) {
        self.inner.advance_ms(delta_ms);
    }
}

impl ClockPort for NotifyingClock {
    fn now_epoch_ms(&self) -> lody_ports::EpochMs {
        self.inner.now_epoch_ms()
    }

    fn now_monotonic_ms(&self) -> lody_ports::MonotonicMs {
        let next = self.mono_tx.borrow().saturating_add(1);
        let _delivered = self.mono_tx.send(next).is_ok();
        self.inner.now_monotonic_ms()
    }

    fn now_iso_utc(&self) -> String {
        self.inner.now_iso_utc()
    }
}

struct WallGuard {
    cancel_tx: Option<std::sync::mpsc::SyncSender<()>>,
    handle: Option<std::thread::JoinHandle<()>>,
    timeout_rx: tokio::sync::watch::Receiver<bool>,
}

impl WallGuard {
    fn new(max_secs: u64) -> Self {
        let (cancel_tx, cancel_rx) = std::sync::mpsc::sync_channel::<()>(0);
        let (timeout_tx, timeout_rx) = tokio::sync::watch::channel(false);
        let handle = std::thread::Builder::new()
            .name("backend-wall-guard".to_string())
            .spawn(move || {
                if matches!(
                    cancel_rx.recv_timeout(Duration::from_secs(max_secs)),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                ) {
                    let _delivered = timeout_tx.send(true).is_ok();
                }
            })
            .expect("spawn wall timeout guard");
        Self {
            cancel_tx: Some(cancel_tx),
            handle: Some(handle),
            timeout_rx,
        }
    }

    fn is_timed_out(&mut self) -> bool {
        *self.timeout_rx.borrow_and_update()
    }
}

impl Drop for WallGuard {
    fn drop(&mut self) {
        drop(self.cancel_tx.take());
        if let Some(h) = self.handle.take() {
            drop(h.join());
        }
    }
}

async fn wait_watch_at_least(rx: &mut tokio::sync::watch::Receiver<u32>, min: u32, max_secs: u64) {
    if *rx.borrow_and_update() >= min {
        return;
    }
    let mut guard = WallGuard::new(max_secs);
    loop {
        if *rx.borrow_and_update() >= min || guard.is_timed_out() {
            break;
        }
        tokio::select! {
            biased;
            res = rx.changed() => {
                if res.is_err() || *rx.borrow_and_update() >= min {
                    break;
                }
            }
            res = guard.timeout_rx.changed() => {
                if res.is_err() || guard.is_timed_out() {
                    break;
                }
            }
        }
    }
    assert!(
        *rx.borrow() >= min,
        "timed out waiting for watch >= {min}, current={}",
        *rx.borrow()
    );
}

async fn wait_http_idle(
    in_flight: &AtomicU32,
    idle_rx: &mut tokio::sync::watch::Receiver<u32>,
    max_secs: u64,
) {
    if in_flight.load(Ordering::SeqCst) == 0 {
        return;
    }
    let mut guard = WallGuard::new(max_secs);
    while in_flight.load(Ordering::SeqCst) > 0 && !guard.is_timed_out() {
        drop(idle_rx.borrow_and_update());
        if in_flight.load(Ordering::SeqCst) == 0 {
            break;
        }
        tokio::select! {
            biased;
            res = idle_rx.changed() => {
                if res.is_err() {
                    break;
                }
            }
            res = guard.timeout_rx.changed() => {
                if res.is_err() || guard.is_timed_out() {
                    break;
                }
            }
        }
    }
    assert_eq!(
        in_flight.load(Ordering::SeqCst),
        0,
        "timed out waiting for in-flight mock HTTP handlers to become idle"
    );
}

async fn advance_virtual(dur: Duration) {
    tokio::time::pause();
    tokio::time::advance(dur).await;
    tokio::time::resume();
}

#[tokio::test(flavor = "current_thread")]
async fn cloud_bridge_presence_stays_online_past_initial_token_ttl_and_revokes_on_second_401() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let (http_idle_tx, mut http_idle_rx) = tokio::sync::watch::channel(0u32);
    let (presence_total_tx, mut presence_total_rx) = tokio::sync::watch::channel(0u32);
    let (presence_gen2_tx, mut presence_gen2_rx) = tokio::sync::watch::channel(0u32);
    let (revoked_mint_tx, mut revoked_mint_rx) = tokio::sync::watch::channel(0u32);
    let (gen3_401_tx, mut gen3_401_rx) = tokio::sync::watch::channel(0u32);
    let mock_state = Arc::new(MockCloudState {
        origin: origin.clone(),
        active_token: parking_lot::Mutex::new("tok_gen1".to_string()),
        token_expires_in_secs: AtomicU32::new(120),
        reject_all_tokens: AtomicBool::new(false),
        token_mint_count: AtomicU32::new(0),
        presence_posts_with_gen2: AtomicU32::new(0),
        presence_posts_total: AtomicU32::new(0),
        presence_sse_forbidden: AtomicBool::new(false),
        in_flight_http: AtomicU32::new(0),
        http_idle_tx,
        presence_total_tx,
        presence_gen2_tx,
        revoked_mint_tx,
        gen3_401_tx,
    });

    let app = Router::new()
        .route("/api/query", post(mock_cloud_query))
        .route("/api/mutation", post(mock_cloud_mutation))
        .route("/api/time", get(mock_cloud_time))
        .route("/api/loro-streams/token", post(mock_cloud_mint_token))
        .route(
            "/gw/ds/lody/{stream_id}",
            get(mock_streams_get)
                .post(mock_streams_post_or_put)
                .put(mock_streams_post_or_put),
        )
        .with_state(Arc::clone(&mock_state));

    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_1", "user": { "id": "user_cloud_1" } }).to_string(),
    )
    .unwrap();

    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.clone()),
        auth_site_url: Some(origin.clone()),
        server_url: Some(origin.clone()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let bridge = CloudSyncBridge::from_env_and_data_dir(env, temp.path()).expect("bridge");
    let syncing = bridge.with_rooms(Arc::new(FakeRooms::default()));
    let (clock, _mono_rx) = NotifyingClock::new(1_760_000_000_000);
    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let p = temp.path().to_path_buf();
        move || b.bootstrap_catalog(&p, "m_cloud_1").unwrap().unwrap()
    })
    .await
    .unwrap();

    let handle = syncing
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: Default::default(),
            machine_id: "m_cloud_1".to_string(),
            default_machine_name: "TestMac".to_string(),
            os: "macos".to_string(),
            cli_version: "0.1.0".to_string(),
            bootstrap,
            sync_port: Arc::new(StubSyncPort),
            local_push_sink: Arc::new(NoopPushSink),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .expect("start bridge");

    // Wait via real notification + independent OS guard while Tokio clock runs normally for loopback I/O.
    wait_watch_at_least(&mut presence_total_rx, 1, 30).await;
    assert!(mock_state.presence_posts_total.load(Ordering::SeqCst) >= 1);

    // Rotate active server token, advance AuthCell virtual TTL, and step SSE/heartbeat timers cleanly
    // in bounded chunks (< connect_timeout) only when mock handlers are idle.
    *mock_state.active_token.lock() = "tok_gen2".to_string();
    clock.advance_ms(95_000);
    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(600)).await;

    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    advance_virtual(Duration::from_secs(8)).await;
    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    advance_virtual(Duration::from_secs(8)).await;
    wait_watch_at_least(&mut presence_gen2_rx, 1, 45).await;

    assert!(
        mock_state.presence_posts_with_gen2.load(Ordering::SeqCst) >= 1,
        "presence heartbeat must stay online past initial TTL via AuthCell refresh"
    );

    // Force server to reject ALL tokens (so freshly minted gen3 also returns 401 -> Revoked).
    mock_state.reject_all_tokens.store(true, Ordering::SeqCst);
    let mints_before_revoke = mock_state.token_mint_count.load(Ordering::SeqCst);
    clock.advance_ms(20_000);
    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    advance_virtual(Duration::from_millis(600)).await;
    wait_watch_at_least(&mut revoked_mint_rx, 1, 45).await;
    wait_watch_at_least(&mut gen3_401_rx, 1, 45).await;
    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(300)).await;
    wait_watch_at_least(&mut gen3_401_rx, 2, 45).await;
    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;

    let mints_after_revoke = mock_state.token_mint_count.load(Ordering::SeqCst);
    assert!(
        mints_after_revoke <= mints_before_revoke + 1,
        "revoked workspace must stop refreshing after new generation 401"
    );
    let posts_after_revoke = mock_state.presence_posts_total.load(Ordering::SeqCst);
    for _ in 0..3 {
        advance_virtual(Duration::from_secs(15)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(
        mock_state.presence_posts_total.load(Ordering::SeqCst),
        posts_after_revoke,
        "revoked workspace must stop all presence heartbeats"
    );

    handle.shutdown();
    server.abort();
}

struct TransientFailRefresher {
    calls: AtomicU32,
    fail_with_transient: AtomicBool,
}

#[async_trait::async_trait]
impl WorkspaceTokenRefresher for TransientFailRefresher {
    async fn fetch_workspace_token(&self, _workspace_id: &str) -> PortResult<LoroStreamsAuthToken> {
        let count = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        if self.fail_with_transient.load(Ordering::SeqCst) {
            return Err(PortError::retryable("control plane 503", None));
        }
        Ok(LoroStreamsAuthToken {
            token: format!("tok_recovered_{count}"),
            gateway_base_url: "https://streams.test".to_string(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_in_secs: 3_600,
        })
    }
}

#[tokio::test(flavor = "current_thread")]
async fn auth_cell_rolling_deploy_grace_survives_transient_gateway_401_and_cooldown_coalesces_refresh_failures()
 {
    tokio::time::pause();
    let clock = Arc::new(VirtualClock::new(1_000_000));

    // Part A (Y-03): Rolling deploy gateway propagation delay returns one 401 on newly minted
    // generation before accepting it; bounded grace retry avoids permanently revoking the workspace.
    let cancel_grace = CancellationToken::new();
    let link_grace = WorkspaceCloudLink::new(
        "ws_rolling",
        TokenSnapshot {
            token: SecretString::new("tok_gen_1"),
            gateway_base_url: "https://streams.test".to_string(),
            generation: 1,
            exp_ms: 1_000_000 + 3_600_000,
        },
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &cancel_grace,
        &FakeRooms::default(),
        no_refresher(),
    );
    let ok_refresher = Arc::new(CountingRefresher {
        calls: AtomicU32::new(0),
        revoked: AtomicBool::new(false),
    });
    let gen2 = link_grace
        .auth
        .on_gateway_unauthorized(1, "401 old token", ok_refresher.as_ref())
        .await
        .expect("initial refresh succeeds");
    assert_eq!(gen2.generation, 2);
    assert_eq!(ok_refresher.calls.load(Ordering::SeqCst), 1);

    // Concurrent gateway 401s on newly minted gen=2 during rolling deploy propagation coalesce
    // into one bounded delayed retry without extra control-plane calls or revocation.
    let mut grace_handles = Vec::new();
    for _ in 0..4 {
        let cell = Arc::clone(&link_grace.auth);
        let r = Arc::clone(&ok_refresher);
        grace_handles.push(tokio::spawn(async move {
            cell.on_gateway_unauthorized(2, "401 key propagating", r.as_ref())
                .await
        }));
    }
    for h in grace_handles {
        let snap = h
            .await
            .unwrap()
            .expect("rolling deploy grace retry succeeds");
        assert_eq!(snap.generation, 3);
        assert_eq!(snap.token.expose_secret(), "tok_gen_2");
    }
    assert_eq!(ok_refresher.calls.load(Ordering::SeqCst), 1);
    assert!(!link_grace.auth.is_revoked());
    assert!(!link_grace.cancel.is_cancelled());

    // Once gateway accepts gen=3 and marks it healthy, auth recovers cleanly.
    link_grace.auth.mark_auth_healthy(3);
    assert!(!link_grace.auth.is_revoked());

    // Conversely, if gateway STILL rejects after the bounded propagation grace, workspace revokes.
    let cancel_real_revoke = CancellationToken::new();
    let link_revoke = WorkspaceCloudLink::new(
        "ws_bad_tok",
        TokenSnapshot {
            token: SecretString::new("tok_gen_1"),
            gateway_base_url: "https://streams.test".to_string(),
            generation: 1,
            exp_ms: 1_000_000 + 3_600_000,
        },
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &cancel_real_revoke,
        &FakeRooms::default(),
        no_refresher(),
    );
    let r2 = Arc::new(CountingRefresher {
        calls: AtomicU32::new(0),
        revoked: AtomicBool::new(false),
    });
    let g2 = link_revoke
        .auth
        .on_gateway_unauthorized(1, "401", r2.as_ref())
        .await
        .unwrap();
    let g3 = link_revoke
        .auth
        .on_gateway_unauthorized(g2.generation, "401", r2.as_ref())
        .await
        .unwrap();
    let revoke_err = link_revoke
        .auth
        .on_gateway_unauthorized(g3.generation, "still invalid", r2.as_ref())
        .await
        .unwrap_err();
    assert!(revoke_err.disposition.is_auth_revoked());
    assert!(link_revoke.auth.is_revoked());
    assert!(link_revoke.cancel.is_cancelled());
    assert_eq!(r2.calls.load(Ordering::SeqCst), 1);

    // Part B (Y-06): Transient refresh failure sets cooldown so N concurrent callers fail fast
    // without calling `fetch_workspace_token` N times serially.
    let cancel_cool = CancellationToken::new();
    let link_cool = WorkspaceCloudLink::new(
        "ws_cooldown",
        TokenSnapshot {
            token: SecretString::new("tok_1"),
            gateway_base_url: "https://streams.test".to_string(),
            generation: 1,
            exp_ms: 1_000_000 + 3_600_000,
        },
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &cancel_cool,
        &FakeRooms::default(),
        no_refresher(),
    );
    let fail_refresher = Arc::new(TransientFailRefresher {
        calls: AtomicU32::new(0),
        fail_with_transient: AtomicBool::new(true),
    });
    let mut cool_handles = Vec::new();
    for _ in 0..8 {
        let cell = Arc::clone(&link_cool.auth);
        let r = Arc::clone(&fail_refresher);
        cool_handles.push(tokio::spawn(async move {
            cell.on_unauthorized(1, "401", r.as_ref()).await
        }));
    }
    for h in cool_handles {
        let err = h.await.unwrap().unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Unavailable);
    }
    assert_eq!(
        fail_refresher.calls.load(Ordering::SeqCst),
        1,
        "N=8 concurrent refresh failures must only call refresher once during cooldown"
    );

    // Subsequent call within cooldown window also fast-fails without hitting refresher.
    clock.advance_ms(1_000);
    let fast_err = link_cool
        .auth
        .on_unauthorized(1, "401", fail_refresher.as_ref())
        .await
        .unwrap_err();
    assert_eq!(fast_err.kind, PortErrorKind::Unavailable);
    assert_eq!(fail_refresher.calls.load(Ordering::SeqCst), 1);

    // Once cooldown expires, refresher is retried and succeeds.
    fail_refresher
        .fail_with_transient
        .store(false, Ordering::SeqCst);
    clock.advance_ms(5_000);
    let recovered = link_cool
        .auth
        .on_unauthorized(1, "401", fail_refresher.as_ref())
        .await
        .expect("refresh succeeds after cooldown expiry");
    assert_eq!(recovered.generation, 2);
    assert_eq!(fail_refresher.calls.load(Ordering::SeqCst), 2);
}

#[tokio::test(flavor = "current_thread")]
async fn cloud_sync_bridge_isolates_workspace_401_and_shares_account_revocation() {
    #[derive(Clone)]
    struct RevocationState {
        in_flight: Arc<AtomicU32>,
        idle_tx: tokio::sync::watch::Sender<u32>,
        catalog_revoked: Arc<AtomicBool>,
        ws_a_token_revoked: Arc<AtomicBool>,
        query_calls: Arc<AtomicU32>,
        ws_a_401_tx: tokio::sync::watch::Sender<u32>,
        ws_b_sse_tx: tokio::sync::watch::Sender<u32>,
        catalog_401_tx: tokio::sync::watch::Sender<u32>,
        origin: String,
    }

    async fn q_handler(
        State(st): State<Arc<RevocationState>>,
        Json(body): Json<Value>,
    ) -> Response {
        st.in_flight.fetch_add(1, Ordering::SeqCst);
        st.query_calls.fetch_add(1, Ordering::SeqCst);
        let path = body.get("path").and_then(Value::as_str).unwrap_or("");
        let resp = match path {
            "deviceAuth:listMyWorkspacesForCliToken" => {
                if st.catalog_revoked.load(Ordering::SeqCst) {
                    st.catalog_401_tx.send_modify(|n| *n = n.saturating_add(1));
                    (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({ "status": "error", "errorCode": "AUTH_REVOKED", "errorMessage": "cli token revoked" })),
                    )
                        .into_response()
                } else {
                    Json(json!({
                        "status": "success",
                        "value": {
                            "valid": true,
                            "userId": "u_bridge",
                            "workspaces": [
                                { "id": "ws_a", "name": "Workspace A" },
                                { "id": "ws_b", "name": "Workspace B" }
                            ]
                        }
                    }))
                    .into_response()
                }
            }
            "machines:canDelegateMachineUseFromCliToken" | "machines:canUseMachineFromCliToken" => {
                let ws_id = body.pointer("/args/workspaceId").and_then(Value::as_str);
                let allowed = ws_id == Some("ws_b") && !st.catalog_revoked.load(Ordering::SeqCst);
                Json(json!({ "status": "success", "value": { "allowed": allowed } }))
                    .into_response()
            }
            _ => (StatusCode::BAD_REQUEST, "unexpected query").into_response(),
        };
        if st.in_flight.fetch_sub(1, Ordering::SeqCst) == 1 {
            st.idle_tx.send_modify(|n| *n = n.saturating_add(1));
        }
        resp
    }

    async fn m_handler() -> Json<Value> {
        Json(json!({
            "status": "success",
            "value": { "success": true, "existing": true, "sharedWithTeam": false }
        }))
    }

    async fn tok_handler(
        State(st): State<Arc<RevocationState>>,
        Json(body): Json<Value>,
    ) -> Response {
        st.in_flight.fetch_add(1, Ordering::SeqCst);
        let ws = body
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let resp = if ws == "ws_a" && st.ws_a_token_revoked.load(Ordering::SeqCst) {
            st.ws_a_401_tx.send_modify(|n| *n = n.saturating_add(1));
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "status": "error", "errorCode": "UNAUTHORIZED", "errorMessage": "ws_a gateway 401" })),
            )
                .into_response()
        } else {
            Json(json!({
                "token": format!("stream_tok_{ws}"),
                "expiresIn": 3600,
                "gatewayBaseUrl": format!("{}/gw", st.origin),
            }))
            .into_response()
        };
        if st.in_flight.fetch_sub(1, Ordering::SeqCst) == 1 {
            st.idle_tx.send_modify(|n| *n = n.saturating_add(1));
        }
        resp
    }

    #[derive(Deserialize)]
    struct StreamQ {
        live: Option<String>,
    }

    async fn stream_handler(
        State(st): State<Arc<RevocationState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<StreamQ>,
    ) -> Response {
        let mut h = HeaderMap::new();
        if q.live.as_deref() == Some("sse") {
            if stream_id.starts_with("ws_b:") {
                st.ws_b_sse_tx.send_modify(|n| *n = n.saturating_add(1));
            }
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::header::HeaderValue::from_static("text/event-stream"),
            );
            return (StatusCode::OK, h, b":ok\n\n".to_vec()).into_response();
        }
        h.insert(
            "stream-next-offset",
            axum::http::header::HeaderValue::from_static("00000000000000000001"),
        );
        (StatusCode::OK, h, Vec::<u8>::new()).into_response()
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let (idle_tx, mut idle_rx) = tokio::sync::watch::channel(0u32);
    let (ws_a_401_tx, mut ws_a_401_rx) = tokio::sync::watch::channel(0u32);
    let (ws_b_sse_tx, mut ws_b_sse_rx) = tokio::sync::watch::channel(0u32);
    let (catalog_401_tx, mut catalog_401_rx) = tokio::sync::watch::channel(0u32);
    let state = Arc::new(RevocationState {
        in_flight: Arc::new(AtomicU32::new(0)),
        idle_tx,
        catalog_revoked: Arc::new(AtomicBool::new(false)),
        ws_a_token_revoked: Arc::new(AtomicBool::new(true)),
        query_calls: Arc::new(AtomicU32::new(0)),
        ws_a_401_tx,
        ws_b_sse_tx,
        catalog_401_tx,
        origin: origin.clone(),
    });
    let app = Router::new()
        .route("/api/query", post(q_handler))
        .route("/api/mutation", post(m_handler))
        .route("/api/loro-streams/token", post(tok_handler))
        .route("/gw/ds/lody/{stream_id}", get(stream_handler))
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        r#"{"token":"tok_b","user":{"id":"u_bridge"}}"#,
    )
    .unwrap();
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.clone()),
        auth_site_url: Some(origin.clone()),
        server_url: Some(origin),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let bridge = CloudSyncBridge::from_env_and_data_dir(env, temp.path()).expect("bridge");
    let syncing = bridge.with_rooms(Arc::new(FakeRooms::default()));
    let backend = bridge
        .backend_port(Arc::new(VirtualClock::new(1_760_000_000_000)))
        .expect("backend");
    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let p = temp.path().to_path_buf();
        move || b.bootstrap_catalog(&p, "m_rem").unwrap().unwrap()
    })
    .await
    .unwrap();

    struct NoopSyncPort;
    impl DataPlaneSyncPort for NoopSyncPort {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn register_local_machine(
            &self,
            _: &WorkspaceId,
            _: &LocalMachineRegistration,
        ) -> PortResult<()> {
            Ok(())
        }
    }

    let handle = syncing
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: temp.path().to_path_buf(),
            machine_id: "m_rem".to_string(),
            default_machine_name: "m_rem".to_string(),
            cli_version: "1.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap,
            sync_port: Arc::new(NoopSyncPort),
            local_push_sink: Arc::new(NoopPushSink),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .expect("start bridge");

    // 1. Single-workspace 401 on ws_a stops ws_a without marking the account revoked; ws_b stays usable.
    wait_watch_at_least(&mut ws_a_401_rx, 1, 30).await;
    wait_watch_at_least(&mut ws_b_sse_rx, 1, 30).await;
    wait_http_idle(&state.in_flight, &mut idle_rx, 30).await;

    assert_eq!(
        backend.control_plane().has_authenticated_session(),
        Some(true)
    );
    let b_wsb = Arc::clone(&backend);
    tokio::task::spawn_blocking(move || {
        let cp = b_wsb.control_plane();
        assert_eq!(
            cp.authenticated_user_id().unwrap(),
            Some(UserId("u_bridge".to_string()))
        );
        assert_eq!(
            cp.verify_delegated_machine_access(&MachineAccessCheck {
                workspace_id: WorkspaceId("ws_b".to_string()),
                requester_user_id: UserId("u_bridge".to_string()),
                machine_id: Some(MachineId("m_rem".to_string())),
                local_project_id: None,
            })
            .unwrap(),
            MachineAccessDecision::Allowed
        );
        assert!(
            cp.verify_session_history_read(
                &WorkspaceId("ws_b".to_string()),
                &MachineId("m_rem".to_string()),
                &SessionId("s_b".to_string()),
                "u_bridge",
            )
            .unwrap()
        );
    })
    .await
    .unwrap();

    // 2. Account-level catalog 401 flips shared auth_revoked -> backend short-circuits with 0 requests.
    state.catalog_revoked.store(true, Ordering::SeqCst);
    advance_virtual(Duration::from_secs(65)).await;
    wait_watch_at_least(&mut catalog_401_rx, 1, 30).await;
    wait_http_idle(&state.in_flight, &mut idle_rx, 30).await;
    // The daemon notes the refusal after the response has left the server.
    let mut guard = WallGuard::new(30);
    while backend.control_plane().has_authenticated_session() != Some(false)
        && !guard.is_timed_out()
    {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        backend.control_plane().has_authenticated_session(),
        Some(false),
        "account-level catalog 401 must propagate shared revocation to BackendPort"
    );
    let queries_before_check = state.query_calls.load(Ordering::SeqCst);
    assert_eq!(
        backend.control_plane().authenticated_user_id().unwrap(),
        None
    );
    assert_eq!(
        state.query_calls.load(Ordering::SeqCst),
        queries_before_check,
        "revoked backend must short-circuit locally without network queries"
    );

    handle.shutdown();
    server.abort();
}

#[tokio::test]
async fn cloud_sync_bridge_from_profile_routes_both_control_and_sync_to_self_hosted() {
    async fn profile_q_handler(
        State(seen_tokens): State<Arc<parking_lot::Mutex<Vec<String>>>>,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        let path = body.get("path").and_then(Value::as_str).unwrap_or("");
        match path {
            "deviceAuth:listMyWorkspacesForCliToken" => {
                if let Some(tok) = body.pointer("/args/token").and_then(Value::as_str) {
                    seen_tokens.lock().push(tok.to_string());
                }
                Json(json!({
                    "status": "success",
                    "value": { "valid": true, "userId": "u_selfhost", "workspaces": [] }
                }))
            }
            _ => Json(json!({ "status": "error", "errorMessage": "unexpected" })),
        }
    }

    let seen_tokens = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let app = Router::new()
        .route("/api/query", post(profile_q_handler))
        .with_state(Arc::clone(&seen_tokens));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let profile = lody_backend::ServerProfile::from_discovery_json(
        &origin,
        &json!({
            "schemaVersion": 1,
            "instanceId": "inst_selfhost_sync",
            "controlApiUrl": origin,
            "authIssuerUrl": origin,
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        })
        .to_string(),
        BackendNetworkPolicy::default(),
    )
    .expect("selfhost profile");

    let base_dir = tempfile::tempdir().unwrap();
    let scoped_dir = profile.scoped_data_dir(base_dir.path());
    std::fs::create_dir_all(&scoped_dir).unwrap();
    std::fs::write(
        scoped_dir.join("credentials.json"),
        r#"{"token":"tok_scoped_only","user":{"id":"u_selfhost"}}"#,
    )
    .unwrap();

    // Cloud platform WITHOUT LODY_SERVER_URL: must use profile URLs, never canonical cloud.
    let env_no_url = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: None,
        auth_site_url: None,
        server_url: None,
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let bridge = CloudSyncBridge::from_profile_and_env(&profile, &env_no_url, &scoped_dir)
        .expect("from_profile_and_env")
        .expect("bridge present");
    assert_eq!(bridge.api_base_url(), origin);
    assert!(!bridge.api_base_url().contains("lody.ai"));

    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let dir = scoped_dir.clone();
        move || b.bootstrap_catalog(&dir, "m_sh").unwrap().unwrap()
    })
    .await
    .unwrap();
    assert_eq!(bootstrap.user_id, "u_selfhost");

    let backend = bridge
        .backend_port(Arc::new(VirtualClock::new(1_760_000_000_000)))
        .expect("backend port");
    let uid = tokio::task::spawn_blocking({
        let b = Arc::clone(&backend);
        move || b.control_plane().authenticated_user_id().unwrap()
    })
    .await
    .unwrap();
    assert_eq!(uid, Some(UserId("u_selfhost".to_string())));
    assert_eq!(
        seen_tokens.lock().as_slice(),
        ["tok_scoped_only", "tok_scoped_only"]
    );

    // Conflicting HostEnv URL must return Conflict.
    let env_conflict = CloudEnvConfig {
        server_url: Some("https://lody.ai".to_string()),
        ..env_no_url
    };
    let conflict = CloudSyncBridge::from_profile_and_env(&profile, &env_conflict, &scoped_dir);
    assert_eq!(
        conflict.err().expect("conflict error").kind,
        PortErrorKind::Conflict
    );

    server.abort();
}
