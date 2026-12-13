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
    PortErrorKind, PortResult, RemoteSyncBridge, RemoteSyncContext, SequentialIdGenerator,
    SessionId, UserId, VirtualClock, WorkspaceId,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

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
            expires_in_secs: 3_600,
        })
    }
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
    crdt_sse_gen1_hits: AtomicU32,
    crdt_sse_gen2_hits: AtomicU32,
    presence_sse_forbidden: AtomicBool,
    in_flight_http: AtomicU32,
    http_idle_tx: tokio::sync::watch::Sender<u32>,
    presence_total_tx: tokio::sync::watch::Sender<u32>,
    presence_gen2_tx: tokio::sync::watch::Sender<u32>,
    crdt_sse_gen1_tx: tokio::sync::watch::Sender<u32>,
    crdt_sse_gen2_tx: tokio::sync::watch::Sender<u32>,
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
    Json(json!({ "status": "success", "value": {} }))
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
        if q.ephemeral.is_none() {
            if auth == "Bearer tok_gen1" {
                let hits = st.crdt_sse_gen1_hits.fetch_add(1, Ordering::SeqCst) + 1;
                let _delivered = st.crdt_sse_gen1_tx.send(hits).is_ok();
            } else if auth == "Bearer tok_gen2" {
                let hits = st.crdt_sse_gen2_hits.fetch_add(1, Ordering::SeqCst) + 1;
                let _delivered = st.crdt_sse_gen2_tx.send(hits).is_ok();
            }
        }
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
    let (crdt_sse_gen1_tx, mut crdt_sse_gen1_rx) = tokio::sync::watch::channel(0u32);
    let (crdt_sse_gen2_tx, mut crdt_sse_gen2_rx) = tokio::sync::watch::channel(0u32);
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
        crdt_sse_gen1_hits: AtomicU32::new(0),
        crdt_sse_gen2_hits: AtomicU32::new(0),
        presence_sse_forbidden: AtomicBool::new(false),
        in_flight_http: AtomicU32::new(0),
        http_idle_tx,
        presence_total_tx,
        presence_gen2_tx,
        crdt_sse_gen1_tx,
        crdt_sse_gen2_tx,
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
    let (clock, _mono_rx) = NotifyingClock::new(1_760_000_000_000);
    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let p = temp.path().to_path_buf();
        move || b.bootstrap_catalog(&p, "m_cloud_1").unwrap().unwrap()
    })
    .await
    .unwrap();

    let handle = bridge
        .start(RemoteSyncContext {
            provider_check: None,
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
    wait_watch_at_least(&mut crdt_sse_gen1_rx, 1, 30).await;
    assert!(mock_state.presence_posts_total.load(Ordering::SeqCst) >= 1);

    // Rotate active server token, advance AuthCell virtual TTL, and step SSE/heartbeat timers cleanly
    // in bounded chunks (< connect_timeout) only when mock handlers are idle.
    *mock_state.active_token.lock() = "tok_gen2".to_string();
    clock.advance_ms(95_000);
    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(600)).await;
    wait_watch_at_least(&mut crdt_sse_gen2_rx, 1, 45).await;

    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    advance_virtual(Duration::from_secs(8)).await;
    wait_http_idle(&mock_state.in_flight_http, &mut http_idle_rx, 30).await;
    advance_virtual(Duration::from_secs(8)).await;
    wait_watch_at_least(&mut presence_gen2_rx, 1, 45).await;

    assert!(
        mock_state.presence_posts_with_gen2.load(Ordering::SeqCst) >= 1,
        "presence heartbeat must stay online past initial TTL via AuthCell refresh"
    );
    assert!(
        mock_state.crdt_sse_gen2_hits.load(Ordering::SeqCst) >= 1,
        "crdt sse must also rotate to refreshed AuthCell token"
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

struct HarnessSyncPort {
    fail_doc_imports_left: AtomicU32,
    import_calls: AtomicU32,
    merge_calls: AtomicU32,
    export_delta_once: AtomicBool,
    exported_count: AtomicU32,
    session_pending: AtomicBool,
    workspace_catalog_exports: AtomicU32,
    meta_import_failed_tx: tokio::sync::watch::Sender<u32>,
    meta_import_ok_tx: tokio::sync::watch::Sender<u32>,
    wf_pending_marked: AtomicU32,
    wf_bootstrapped_marked: AtomicU32,
}

impl DataPlaneSyncPort for HarnessSyncPort {
    fn mark_remote_room_sync_pending(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        if workspace_id.0 == "ws_retry"
            && matches!(room, DataPlaneRoom::FlockDoc { flock_doc_id } if flock_doc_id == "ws_retry:wf:workspace")
        {
            self.wf_pending_marked.fetch_add(1, Ordering::SeqCst);
        }
        Ok(())
    }

    fn mark_remote_room_bootstrapped(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
    ) -> PortResult<()> {
        if workspace_id.0 == "ws_retry"
            && matches!(room, DataPlaneRoom::FlockDoc { flock_doc_id } if flock_doc_id == "ws_retry:wf:workspace")
        {
            self.wf_bootstrapped_marked.fetch_add(1, Ordering::SeqCst);
        }
        Ok(())
    }

    fn import_room_delta(
        &self,
        _workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        _delta: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.import_calls.fetch_add(1, Ordering::SeqCst);
        if matches!(room, DataPlaneRoom::Meta)
            && self.fail_doc_imports_left.swap(0, Ordering::SeqCst) > 0
        {
            let next = self.meta_import_failed_tx.borrow().saturating_add(1);
            let _delivered = self.meta_import_failed_tx.send(next).is_ok();
            return Err(PortError::retryable("transient local db failure", None));
        }
        Ok(Some("v_imported".to_string()))
    }

    fn merge_imported_delta_versions(
        &self,
        room: &DataPlaneRoom,
        _have_version: Option<&str>,
        _payloads: &[DataPlaneDelta],
    ) -> PortResult<Option<String>> {
        let count = self.merge_calls.fetch_add(1, Ordering::SeqCst) + 1;
        if matches!(room, DataPlaneRoom::Meta) {
            let _delivered = self.meta_import_ok_tx.send(count).is_ok();
        }
        Ok(Some("v_merged".to_string()))
    }

    fn export_room_delta(
        &self,
        _workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        _have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        if matches!(room, DataPlaneRoom::FlockDoc { flock_doc_id } if flock_doc_id.ends_with(":wf:workspace"))
        {
            self.workspace_catalog_exports
                .fetch_add(1, Ordering::SeqCst);
        }
        if matches!(room, DataPlaneRoom::Doc { doc_id } if doc_id == "session-push-retry")
            && self.export_delta_once.load(Ordering::SeqCst)
        {
            let idx = self.exported_count.fetch_add(1, Ordering::SeqCst);
            return Ok(DataPlaneSyncResult {
                payload: Some(DataPlaneDelta::DocUpdate {
                    data_base64: STANDARD.encode(format!("local-delta-{idx}")),
                }),
                server_version: Some(format!("v_push_{idx}")),
            });
        }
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
        workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<Vec<LoroMetaSessionInfo>> {
        Ok(
            if self.session_pending.load(Ordering::SeqCst) && workspace_id.0 == "ws_retry" {
                vec![LoroMetaSessionInfo {
                    session_id: "session-retry".to_string(),
                    machine_id: machine_id.to_string(),
                    owner_user_id: Some("user_h_1".to_string()),
                    agent_config_id: None,
                    cli_type: "test".to_string(),
                    agent_type: "test".to_string(),
                    project_kind: None,
                    local_project_id: None,
                    local_project_path: None,
                    use_worktree: false,
                    is_worktree: false,
                    project_branch: None,
                    base_branch: None,
                    branch_name: None,
                    parent_session_id: None,
                    repo_full_name: None,
                    acp_session_id: None,
                    history_backend: None,
                    message_queue_updated_at: None,
                    latest_user_msg_id: Some("message-1".to_string()),
                    last_handled_user_msg_id: None,
                    processing_user_msg_id: None,
                    last_canceled_turn: None,
                    is_archived: false,
                    is_deleted: false,
                }]
            } else {
                Vec::new()
            },
        )
    }
}

struct BridgeHarnessState {
    origin: String,
    in_flight_http: AtomicU32,
    http_idle_tx: tokio::sync::watch::Sender<u32>,
    mint_calls_ws_retry: AtomicU32,
    mint_retry_503_tx: tokio::sync::watch::Sender<u32>,
    mint_calls_ws_revoked: AtomicU32,
    meta_boot_attempts: AtomicU32,
    meta_boot_tx: tokio::sync::watch::Sender<u32>,
    mf_boot_attempts: AtomicU32,
    mf_boot_tx: tokio::sync::watch::Sender<u32>,
    meta_sse_offsets: parking_lot::Mutex<Vec<String>>,
    meta_sse_send_data_once: AtomicBool,
    session_boot_attempts: AtomicU32,
    session_boot_tx: tokio::sync::watch::Sender<u32>,
    session_sse_hits: AtomicU32,
    session_sse_tx: tokio::sync::watch::Sender<u32>,
    workspace_catalog_boot_attempts: AtomicU32,
    workspace_catalog_boot_tx: tokio::sync::watch::Sender<u32>,
    workspace_catalog_sse_hits: AtomicU32,
    workspace_catalog_sse_tx: tokio::sync::watch::Sender<u32>,
    push_session_attempts: AtomicU32,
    push_503_tx: tokio::sync::watch::Sender<u32>,
    push_session_ok: AtomicU32,
    release_first_push: tokio::sync::Notify,
    push_ok_tx: tokio::sync::watch::Sender<u32>,
    presence_posts: AtomicU32,
    presence_tx: tokio::sync::watch::Sender<u32>,
    sse_hits: AtomicU32,
    sse_hits_tx: tokio::sync::watch::Sender<u32>,
    sse_offset_10_tx: tokio::sync::watch::Sender<u32>,
}

#[derive(Deserialize)]
struct HarnessMintBody {
    #[serde(rename = "workspaceId")]
    workspace_id: String,
}

#[derive(Deserialize)]
struct HarnessStreamQuery {
    live: Option<String>,
    offset: Option<String>,
    ephemeral: Option<String>,
}

async fn harness_query(Json(body): Json<ConvexCallBody>) -> Json<Value> {
    let val = match body.path.as_str() {
        "deviceAuth:listMyWorkspacesForCliToken" => json!({
            "valid": true,
            "userId": "user_h_1",
            "workspaces": [
                { "id": "ws_retry", "name": "Retry WS", "slug": "retry", "role": "owner" },
                { "id": "ws_revoked", "name": "Revoked WS", "slug": "revoked", "role": "owner", "contentMode": "plaintext" },
                { "id": "ws_e2ee", "name": "Encrypted WS", "slug": "encrypted", "role": "owner", "contentMode": "e2ee", "genesisHash": "1111111111111111111111111111111111111111111111111111111111111111" },
                { "id": "ws_genesis_only", "name": "Bound WS", "slug": "bound", "role": "owner", "genesisHash": "2222222222222222222222222222222222222222222222222222222222222222" },
                { "id": "ws_unknown", "name": "Unknown WS", "slug": "unknown", "role": "owner", "contentMode": "future" },
                { "id": "ws_retained" },
                { "id": "ws_unreadable" },
                { "id": "ws_catalog_bound" },
                { "id": "ws_null", "contentMode": null },
                { "id": "ws_empty", "contentMode": "" },
                { "id": "ws_partial", "contentModeVersion": 1 },
                { "id": "ws_crypto", "cryptoOrgId": "bound" }
            ]
        }),
        _ => json!(null),
    };
    Json(json!({ "status": "success", "value": val }))
}

async fn harness_mutation() -> Json<Value> {
    Json(json!({ "status": "success", "value": {} }))
}

async fn harness_time() -> Json<Value> {
    Json(json!({ "serverTimeMs": 1_760_000_000_000u64 }))
}

async fn harness_mint_token(
    State(st): State<Arc<BridgeHarnessState>>,
    Json(body): Json<HarnessMintBody>,
) -> Response {
    let _in_flight = enter_http(&st.in_flight_http, &st.http_idle_tx);
    if body.workspace_id == "ws_revoked" {
        st.mint_calls_ws_revoked.fetch_add(1, Ordering::SeqCst);
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "revoked cli token" })),
        )
            .into_response();
    }
    let attempt = st.mint_calls_ws_retry.fetch_add(1, Ordering::SeqCst) + 1;
    if attempt == 1 {
        let _delivered = st.mint_retry_503_tx.send(1).is_ok();
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::RETRY_AFTER,
            axum::http::HeaderValue::from_static("1"),
        );
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            headers,
            Json(json!({ "error": "control plane starting" })),
        )
            .into_response();
    }
    Json(json!({
        "token": "tok_harness_ok",
        "gatewayBaseUrl": format!("{}/gw", st.origin),
        "expiresIn": 3600
    }))
    .into_response()
}

async fn harness_stream_get(
    State(st): State<Arc<BridgeHarnessState>>,
    axum::extract::Path(stream_id): axum::extract::Path<String>,
    Query(q): Query<HarnessStreamQuery>,
) -> Result<(HeaderMap, String), StatusCode> {
    let _in_flight = enter_http(&st.in_flight_http, &st.http_idle_tx);
    if stream_id.ends_with(":wf:workspace") {
        if q.live.as_deref() == Some("sse") {
            let hits = st.workspace_catalog_sse_hits.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.workspace_catalog_sse_tx.send(hits).is_ok();
            let mut headers = HeaderMap::new();
            headers.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((headers, ":ok\n\n".to_string()));
        }
        let attempt = st
            .workspace_catalog_boot_attempts
            .fetch_add(1, Ordering::SeqCst)
            + 1;
        let _delivered = st.workspace_catalog_boot_tx.send(attempt).is_ok();
        let mut headers = HeaderMap::new();
        headers.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        return Ok((headers, String::new()));
    }
    if stream_id.ends_with(":s:session-retry") {
        if q.live.as_deref() == Some("sse") {
            let hits = st.session_sse_hits.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.session_sse_tx.send(hits).is_ok();
            let mut headers = HeaderMap::new();
            headers.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((headers, ":ok\n\n".to_string()));
        }
        let attempt = st.session_boot_attempts.fetch_add(1, Ordering::SeqCst) + 1;
        let _delivered = st.session_boot_tx.send(attempt).is_ok();
        if attempt == 1 {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
    }
    if stream_id.ends_with(":meta") && q.live.is_none() && q.ephemeral.is_none() {
        let n = st.meta_boot_attempts.fetch_add(1, Ordering::SeqCst) + 1;
        let _delivered = st.meta_boot_tx.send(n).is_ok();
        if n == 1 {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        return Ok((h, String::new()));
    }
    if stream_id.contains(":mf:") && q.live.is_none() {
        let n = st.mf_boot_attempts.fetch_add(1, Ordering::SeqCst) + 1;
        let _delivered = st.mf_boot_tx.send(n).is_ok();
        if n == 1 {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        return Ok((h, String::new()));
    }
    if q.live.as_deref() == Some("sse") {
        let total = st.sse_hits.fetch_add(1, Ordering::SeqCst) + 1;
        let _delivered = st.sse_hits_tx.send(total).is_ok();
        if stream_id.ends_with(":meta") && q.ephemeral.is_none() {
            let off = q.offset.clone().unwrap_or_default();
            st.meta_sse_offsets.lock().push(off.clone());
            if off == "00000000000000000010" {
                let next = st.sse_offset_10_tx.borrow().saturating_add(1);
                let _delivered = st.sse_offset_10_tx.send(next).is_ok();
            }
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            if st.meta_sse_send_data_once.load(Ordering::SeqCst) && off == "00000000000000000001" {
                let item = serde_json::to_vec(&json!({ "entries": [] })).unwrap();
                let mut framed = Vec::new();
                framed.extend_from_slice(&(item.len() as u32).to_be_bytes());
                framed.extend_from_slice(&item);
                let b64 = STANDARD.encode(&framed);
                return Ok((
                    h,
                    format!(
                        "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000010\"}}\n\n"
                    ),
                ));
            }
            return Ok((
                h,
                "event: control\ndata: {\"streamNextOffset\":\"00000000000000000001\"}\n\n"
                    .to_string(),
            ));
        }
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/event-stream"),
        );
        return Ok((h, ":ok\n\n".to_string()));
    }
    let mut h = HeaderMap::new();
    h.insert(
        "stream-next-offset",
        axum::http::HeaderValue::from_static("00000000000000000001"),
    );
    Ok((h, String::new()))
}

async fn harness_stream_post_or_put(
    State(st): State<Arc<BridgeHarnessState>>,
    axum::extract::Path(stream_id): axum::extract::Path<String>,
    Query(q): Query<HarnessStreamQuery>,
) -> StatusCode {
    if q.ephemeral.as_deref() == Some("presence") {
        let _in_flight = enter_http(&st.in_flight_http, &st.http_idle_tx);
        let total = st.presence_posts.fetch_add(1, Ordering::SeqCst) + 1;
        let _delivered = st.presence_tx.send(total).is_ok();
        return StatusCode::OK;
    }
    if stream_id.ends_with(":s:push-retry") {
        let _in_flight = enter_http(&st.in_flight_http, &st.http_idle_tx);
        let attempt = st.push_session_attempts.fetch_add(1, Ordering::SeqCst) + 1;
        if attempt <= 2 {
            let _delivered = st.push_503_tx.send(attempt).is_ok();
            return StatusCode::SERVICE_UNAVAILABLE;
        }
        let ok = st.push_session_ok.fetch_add(1, Ordering::SeqCst) + 1;
        let _delivered = st.push_ok_tx.send(ok).is_ok();
        if ok == 1 {
            drop(_in_flight);
            st.release_first_push.notified().await;
        }
        return StatusCode::OK;
    }
    StatusCode::OK
}

#[tokio::test(flavor = "current_thread")]
async fn cloud_bridge_retries_bootstrap_preserves_sse_offset_on_import_error_and_retries_non_401_push()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let (http_idle_tx, mut http_idle_rx) = tokio::sync::watch::channel(0u32);
    let (mint_retry_503_tx, mut mint_retry_503_rx) = tokio::sync::watch::channel(0u32);
    let (meta_boot_tx, mut meta_boot_rx) = tokio::sync::watch::channel(0u32);
    let (mf_boot_tx, mut mf_boot_rx) = tokio::sync::watch::channel(0u32);
    let (push_503_tx, mut push_503_rx) = tokio::sync::watch::channel(0u32);
    let (meta_import_failed_tx, mut meta_import_failed_rx) = tokio::sync::watch::channel(0u32);
    let (meta_import_ok_tx, mut meta_import_ok_rx) = tokio::sync::watch::channel(0u32);
    let (push_ok_tx, mut push_ok_rx) = tokio::sync::watch::channel(0u32);
    let (presence_tx, mut presence_rx) = tokio::sync::watch::channel(0u32);
    let (sse_hits_tx, mut sse_hits_rx) = tokio::sync::watch::channel(0u32);
    let (sse_offset_10_tx, mut sse_offset_10_rx) = tokio::sync::watch::channel(0u32);
    let (session_boot_tx, mut session_boot_rx) = tokio::sync::watch::channel(0u32);
    let (session_sse_tx, mut session_sse_rx) = tokio::sync::watch::channel(0u32);
    let (workspace_catalog_boot_tx, mut workspace_catalog_boot_rx) =
        tokio::sync::watch::channel(0u32);
    let (workspace_catalog_sse_tx, mut workspace_catalog_sse_rx) =
        tokio::sync::watch::channel(0u32);

    let state = Arc::new(BridgeHarnessState {
        origin: origin.clone(),
        in_flight_http: AtomicU32::new(0),
        http_idle_tx,
        mint_calls_ws_retry: AtomicU32::new(0),
        mint_retry_503_tx,
        mint_calls_ws_revoked: AtomicU32::new(0),
        meta_boot_attempts: AtomicU32::new(0),
        meta_boot_tx,
        mf_boot_attempts: AtomicU32::new(0),
        mf_boot_tx,
        meta_sse_offsets: parking_lot::Mutex::new(Vec::new()),
        meta_sse_send_data_once: AtomicBool::new(false),
        session_boot_attempts: AtomicU32::new(0),
        session_boot_tx,
        session_sse_hits: AtomicU32::new(0),
        session_sse_tx,
        workspace_catalog_boot_attempts: AtomicU32::new(0),
        workspace_catalog_boot_tx,
        workspace_catalog_sse_hits: AtomicU32::new(0),
        workspace_catalog_sse_tx,
        push_session_attempts: AtomicU32::new(0),
        push_503_tx,
        push_session_ok: AtomicU32::new(0),
        release_first_push: tokio::sync::Notify::new(),
        push_ok_tx,
        presence_posts: AtomicU32::new(0),
        presence_tx,
        sse_hits: AtomicU32::new(0),
        sse_hits_tx,
        sse_offset_10_tx,
    });

    let app = Router::new()
        .route("/api/query", post(harness_query))
        .route("/api/mutation", post(harness_mutation))
        .route("/api/time", get(harness_time))
        .route("/api/loro-streams/token", post(harness_mint_token))
        .route("/gw/ds/lody/{stream_id}/bootstrap", get(harness_stream_get))
        .route(
            "/gw/ds/lody/{stream_id}",
            get(harness_stream_get)
                .post(harness_stream_post_or_put)
                .put(harness_stream_post_or_put),
        )
        .with_state(Arc::clone(&state));

    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_h", "user": { "id": "user_h_1" } }).to_string(),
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
    let (clock, mut mono_rx) = NotifyingClock::new(1_760_000_000_000);
    {
        use sha2::{Digest, Sha256};
        let identities = temp
            .path()
            .join("e2ee")
            .join(hex::encode(Sha256::digest(b"user_h_1")));
        let retained = identities.join("ws_retained");
        std::fs::create_dir_all(&retained).unwrap();
        std::fs::write(retained.join("binding.json"), b"{}").unwrap();

        let unreadable = identities.join("ws_unreadable");
        std::fs::create_dir_all(&unreadable).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("missing", unreadable.join("binding.json")).unwrap();
        #[cfg(not(unix))]
        std::fs::create_dir(unreadable.join("binding.json")).unwrap();
    }
    std::fs::write(
        temp.path().join("workspace-catalog.json.e2ee"),
        json!({
            "identity": { "userId": "user_h_1" },
            "machine": { "machineId": "m_h_1" },
            "workspaces": [{ "workspaceId": "ws_catalog_bound", "contentMode": "e2ee" }]
        })
        .to_string(),
    )
    .unwrap();
    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let p = temp.path().to_path_buf();
        move || b.bootstrap_catalog(&p, "m_h_1").unwrap().unwrap()
    })
    .await
    .unwrap();
    assert_eq!(
        bootstrap
            .workspaces
            .iter()
            .map(|workspace| workspace.workspace_id.as_str())
            .collect::<Vec<_>>(),
        ["ws_retry", "ws_revoked"],
        "Plaintext mounts must exclude encrypted and bound workspaces even when mode is missing"
    );

    let sync_port = Arc::new(HarnessSyncPort {
        fail_doc_imports_left: AtomicU32::new(0),
        import_calls: AtomicU32::new(0),
        merge_calls: AtomicU32::new(0),
        export_delta_once: AtomicBool::new(false),
        exported_count: AtomicU32::new(0),
        session_pending: AtomicBool::new(true),
        workspace_catalog_exports: AtomicU32::new(0),
        meta_import_failed_tx,
        meta_import_ok_tx,
        wf_pending_marked: AtomicU32::new(0),
        wf_bootstrapped_marked: AtomicU32::new(0),
    });

    let (push_tx, mut push_rx) = tokio::sync::mpsc::unbounded_channel::<(String, DataPlaneRoom)>();
    struct ForwardingPushSink(tokio::sync::mpsc::UnboundedSender<(String, DataPlaneRoom)>);
    impl DataPlanePushSink for ForwardingPushSink {
        fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
            drop(self.0.send((workspace_id.to_string(), room)));
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    let handle = bridge
        .start(RemoteSyncContext {
            provider_check: None,
            data_dir: Default::default(),
            machine_id: "m_h_1".to_string(),
            default_machine_name: "HarnessMac".to_string(),
            os: "macos".to_string(),
            cli_version: "0.1.0".to_string(),
            bootstrap,
            sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            local_push_sink: Arc::new(ForwardingPushSink(push_tx)),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .expect("start bridge");

    // Y-01: Handshake each 503 step on real loopback HTTP before advancing its exact retry timer
    // (`ws_retry` is the sole caller of `now_monotonic_ms()` until `mf` bootstrap completes).
    wait_watch_at_least(&mut mint_retry_503_rx, 1, 30).await;
    wait_watch_at_least(&mut mono_rx, 1, 30).await;
    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_secs(1)).await;

    wait_watch_at_least(&mut meta_boot_rx, 1, 30).await;
    wait_watch_at_least(&mut mono_rx, 2, 30).await;
    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(550)).await;

    wait_watch_at_least(&mut mf_boot_rx, 1, 30).await;
    wait_watch_at_least(&mut mono_rx, 3, 30).await;
    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(1_050)).await;

    wait_watch_at_least(&mut presence_rx, 1, 30).await;
    wait_watch_at_least(&mut sse_hits_rx, 2, 30).await;
    assert_eq!(state.mint_calls_ws_retry.load(Ordering::SeqCst), 2);
    assert_eq!(state.meta_boot_attempts.load(Ordering::SeqCst), 3);
    assert_eq!(state.mf_boot_attempts.load(Ordering::SeqCst), 2);
    assert_eq!(
        state.mint_calls_ws_revoked.load(Ordering::SeqCst),
        1,
        "Revoked workspace must not retry bootstrap"
    );
    wait_watch_at_least(&mut session_boot_rx, 1, 30).await;
    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(550)).await;
    wait_watch_at_least(&mut session_boot_rx, 2, 30).await;
    wait_watch_at_least(&mut session_sse_rx, 1, 30).await;
    wait_watch_at_least(&mut workspace_catalog_boot_rx, 1, 30).await;
    wait_watch_at_least(&mut workspace_catalog_sse_rx, 1, 30).await;
    assert_eq!(sync_port.wf_pending_marked.load(Ordering::SeqCst), 1);
    assert_eq!(sync_port.wf_bootstrapped_marked.load(Ordering::SeqCst), 1);
    assert_eq!(
        state.session_boot_attempts.load(Ordering::SeqCst),
        2,
        "a one-time Session document 503 must retry without another Meta update"
    );
    sync_port.session_pending.store(false, Ordering::SeqCst);
    handle.notify_room_updated(
        "ws_retry",
        DataPlaneRoom::FlockDoc {
            flock_doc_id: "ws_retry:wf:workspace".to_string(),
        },
    );
    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        sync_port.workspace_catalog_exports.load(Ordering::SeqCst),
        0,
        "workspace MCP catalog subscription is read-only"
    );
    // Drain the initial meta notify_room_updated emitted upon entering Live.
    while push_rx.try_recv().is_ok() {}

    // Y-02: Make `import_room_delta` fail once for `Meta` while SSE sends `data` + `control`
    // (`streamNextOffset = 00000000000000000010`), advancing each SSE backoff only after the
    // sync-port handshake completes.
    sync_port.fail_doc_imports_left.store(1, Ordering::SeqCst);
    state.meta_sse_send_data_once.store(true, Ordering::SeqCst);
    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    advance_virtual(Duration::from_millis(2_050)).await;
    wait_watch_at_least(&mut meta_import_failed_rx, 1, 30).await;

    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(4_050)).await;
    wait_watch_at_least(&mut meta_import_ok_rx, 1, 30).await;

    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(4_050)).await;
    wait_watch_at_least(&mut sse_offset_10_rx, 1, 30).await;
    let offsets = state.meta_sse_offsets.lock().clone();
    let offset_1_count = offsets
        .iter()
        .filter(|o| o.as_str() == "00000000000000000001")
        .count();
    assert!(
        offset_1_count >= 2,
        "SSE must reconnect at previous offset after import failure; observed offsets: {offsets:?}"
    );
    assert_eq!(sync_port.import_calls.load(Ordering::SeqCst), 2);
    assert_eq!(
        sync_port.merge_calls.load(Ordering::SeqCst),
        1,
        "merge_imported_delta_versions must run only after successful import"
    );

    // Y-08: Trigger a local session doc delta whose first two POSTs fail with 503; verify the
    // room push retry scheduler delivers the delta on attempt 3 without another notify call.
    sync_port.export_delta_once.store(true, Ordering::SeqCst);
    let session_room = DataPlaneRoom::Doc {
        doc_id: "session-push-retry".to_string(),
    };
    // No yield on this current-thread runtime: one room can receive a burst of
    // local writes before the transport gets a chance to drain even one task.
    let metrics = tokio::runtime::Handle::current().metrics();
    let before = metrics.num_alive_tasks();
    for _ in 0..4096 {
        handle.notify_room_updated("ws_retry", session_room.clone());
    }
    let queued = metrics.num_alive_tasks().saturating_sub(before);
    assert!(queued <= 1, "queued {queued} push tasks for one session");
    wait_watch_at_least(&mut push_503_rx, 1, 30).await;
    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(550)).await;

    wait_watch_at_least(&mut push_503_rx, 2, 30).await;
    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    tokio::task::yield_now().await;
    advance_virtual(Duration::from_millis(1_050)).await;

    wait_watch_at_least(&mut push_ok_rx, 1, 30).await;
    assert_eq!(state.push_session_attempts.load(Ordering::SeqCst), 3);
    assert_eq!(state.push_session_ok.load(Ordering::SeqCst), 1);
    // The server has the first payload but has not acknowledged it. Later
    // changes must reach the peer even if there are no more notifications.
    let before = metrics.num_alive_tasks();
    for _ in 0..4096 {
        handle.notify_room_updated("ws_retry", session_room.clone());
    }
    assert!(metrics.num_alive_tasks().saturating_sub(before) <= 1);
    state.release_first_push.notify_one();
    wait_watch_at_least(&mut push_ok_rx, 2, 30).await;

    handle.shutdown();
    server.abort();
}

#[derive(Default)]
struct MockConvexE2eeState {
    expected_bearer: String,
    expected_credential: String,
    server_time_ms: u64,
    workspaces: std::collections::BTreeMap<String, MockE2eeWorkspace>,
    account_pairings: std::collections::BTreeMap<String, MockAccountPairing>,
    vaults: std::collections::BTreeMap<String, MockVault>,
    staged_groups: std::collections::BTreeMap<String, Value>,
    mailboxes: std::collections::BTreeMap<(String, u32, String), Vec<MockMailboxItem>>,
    seen_append_requests: std::collections::BTreeMap<(String, String), (Vec<u8>, String)>,
    append_calls: usize,
    history_calls: usize,
    stage_calls: usize,
    mailbox_put_calls: usize,
    inject_revoked_once: bool,
}

struct MockE2eeWorkspace {
    genesis_hash: String,
    records: Vec<Vec<u8>>,
    record_hashes: Vec<String>,
}

struct MockAccountPairing {
    request_id: String,
    status: String,
    device_name: String,
    requested_at: u64,
    expires_at: u64,
    lookup_id: String,
    request_hex: String,
    request_tag_hex: String,
    workspaces: Value,
    approvals: Vec<Value>,
}

#[derive(Default)]
struct MockVault {
    entries: std::collections::BTreeMap<String, Value>,
    index: Option<(u64, String, Value)>,
}

#[derive(Clone)]
struct MockMailboxItem {
    id: String,
    sender: String,
    frame_hex: String,
}

fn mock_convex_ok(value: Value) -> (StatusCode, Json<Value>) {
    (StatusCode::OK, Json(json!({ "status": "success", "value": value })))
}

fn mock_convex_e2ee_err(status: StatusCode, code: &str, msg: &str) -> (StatusCode, Json<Value>) {
    (
        status,
        Json(json!({
            "status": "error",
            "errorMessage": msg,
            "errorData": { "code": code },
        })),
    )
}

fn check_mock_bearer(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|raw| raw == format!("Bearer {expected}"))
}

async fn mock_e2ee_convex_rpc(
    State(st): State<Arc<parking_lot::Mutex<MockConvexE2eeState>>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let path = body.get("path").and_then(Value::as_str).unwrap_or("").to_string();
    let args = body.get("args").cloned().unwrap_or(Value::Null);
    let mut guard = st.lock();
    if guard.inject_revoked_once {
        guard.inject_revoked_once = false;
        return mock_convex_e2ee_err(
            StatusCode::from_u16(560).unwrap_or(StatusCode::BAD_GATEWAY),
            "e2ee_device_revoked",
            "device revoked",
        );
    }

    let expected_bearer = guard.expected_bearer.clone();
    let expected_cred = guard.expected_credential.clone();

    match path.as_str() {
        "e2eeWorkspaces:create" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let name = args.get("name").and_then(Value::as_str).unwrap_or("ws").to_string();
            let slug = args.get("slug").and_then(Value::as_str).unwrap_or("ws").to_string();
            let genesis_hex = args.get("genesisRecordHex").and_then(Value::as_str).unwrap_or("");
            let Ok(genesis_bytes) = loro_e2ee::from_hex(genesis_hex) else {
                return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "bad genesis hex");
            };
            let Ok(hash_bytes) = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                &genesis_bytes,
                &loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1,
            ) else {
                return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "bad genesis record");
            };
            let hash = loro_e2ee::to_lower_hex(&hash_bytes);
            let ws_id = "ws-cloud-1".to_string();
            guard.workspaces.insert(
                ws_id.clone(),
                MockE2eeWorkspace {
                    genesis_hash: hash.clone(),
                    records: vec![genesis_bytes],
                    record_hashes: vec![hash.clone()],
                },
            );
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": hash,
                "genesisHash": hash,
                "activation": "control-only",
                "name": name,
                "slug": slug,
            }))
        }
        "e2eeWorkspaces:describe" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let ws_id = args.get("workspaceId").and_then(Value::as_str).unwrap_or("");
            let Some(ws) = guard.workspaces.get(ws_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing ws");
            };
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": ws.genesis_hash,
                "genesisHash": ws.genesis_hash,
                "activation": "control-only",
            }))
        }
        "e2eeWorkspaces:ledgerHead" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let ws_id = args.get("workspaceId").and_then(Value::as_str).unwrap_or("");
            let Some(ws) = guard.workspaces.get(ws_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing ws");
            };
            let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": ws.records.len() },
            }))
        }
        "e2eeWorkspaces:history" => {
            guard.history_calls += 1;
            let has_cred = args
                .get("credential")
                .and_then(Value::as_str)
                .is_some_and(|c| c == expected_cred);
            if !check_mock_bearer(&headers, &expected_bearer) && !has_cred {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let ws_id = args.get("workspaceId").and_then(Value::as_str).unwrap_or("");
            let Some(ws) = guard.workspaces.get(ws_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing ws");
            };
            let start = if let Some(cur) = args.get("cursor").and_then(Value::as_str) {
                cur.strip_prefix("cur:").and_then(|s| s.parse::<usize>().ok()).unwrap_or(0)
            } else {
                args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize
            };
            let limit = (args.get("limit").and_then(Value::as_u64).unwrap_or(129) as usize).clamp(1, 129);
            let total = ws.records.len();
            let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
            if start >= total {
                return mock_convex_ok(json!({
                    "workspaceId": ws_id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": { "headHash": head_hash, "length": total },
                    "startIndex": start,
                    "recordsHex": [],
                    "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                    "nextCursor": null,
                }));
            }
            let end = total.min(start + limit);
            let records_hex: Vec<String> = ws.records[start..end].iter().map(|r| loro_e2ee::to_lower_hex(r)).collect();
            let next_cursor = (end < total).then(|| format!("cur:{end}"));
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": total },
                "startIndex": start,
                "recordsHex": records_hex,
                "position": format!("p1:{ws_id}:{end}:{head_hash}"),
                "nextCursor": next_cursor,
            }))
        }
        "e2eeWorkspaces:appendRecord" => {
            guard.append_calls += 1;
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let ws_id = args.get("workspaceId").and_then(Value::as_str).unwrap_or("").to_string();
            let req_id = args.get("requestId").and_then(Value::as_str).unwrap_or("").to_string();
            let rec_hex = args.get("recordHex").and_then(Value::as_str).unwrap_or("");
            let Ok(rec_bytes) = loro_e2ee::from_hex(rec_hex) else {
                return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "bad hex");
            };
            let profile = loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1;
            let Ok(decoded) = loro_e2ee::loro_e2ee_core::protocol::ledger::decode_record(&rec_bytes, &profile) else {
                return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "bad record");
            };
            let Ok(rec_hash_bytes) = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(&rec_bytes, &profile) else {
                return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "bad hash");
            };
            let rec_hash = loro_e2ee::to_lower_hex(&rec_hash_bytes);
            if rec_hash != req_id {
                return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "requestId mismatch");
            }
            if let Some((prev_bytes, prev_hash)) = guard.seen_append_requests.get(&(ws_id.clone(), req_id.clone())) {
                if prev_bytes == &rec_bytes {
                    let ws = guard.workspaces.get(&ws_id).expect("ws exists");
                    return mock_convex_ok(json!({
                        "status": "committed",
                        "recordHash": prev_hash,
                        "historyPage": {
                            "workspaceId": ws_id,
                            "genesisHash": ws.genesis_hash,
                            "checkpoint": { "headHash": ws.record_hashes.last().cloned().unwrap_or_default(), "length": ws.records.len() },
                            "startIndex": ws.records.len().saturating_sub(1),
                            "recordsHex": [rec_hex],
                            "position": format!("p1:{ws_id}:{}", ws.records.len()),
                            "nextCursor": null,
                        }
                    }));
                }
                return mock_convex_e2ee_err(StatusCode::CONFLICT, "e2ee_ledger_conflict", "idempotency conflict");
            }
            let (prev_hash, op) = match decoded.body {
                loro_e2ee::loro_e2ee_core::protocol::ledger::RecordBody::Genesis { .. } => {
                    return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "appendRecord forbids genesis");
                }
                loro_e2ee::loro_e2ee_core::protocol::ledger::RecordBody::Ordinary { previous_hash, operation, .. } => {
                    (loro_e2ee::to_lower_hex(&previous_hash), operation)
                }
            };
            if let loro_e2ee::loro_e2ee_core::protocol::ledger::Operation::AdmitDevice { possession_digest: expected_digest, .. } = op {
                let ev_hex = args.get("evidenceHex").and_then(Value::as_str).unwrap_or("");
                let cred_hash = args.get("credentialHash").and_then(Value::as_str).unwrap_or("");
                let Ok(ev_bytes) = loro_e2ee::from_hex(ev_hex) else {
                    return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "missing evidenceHex for AdmitDevice");
                };
                if cred_hash.len() != 64 {
                    return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "missing credentialHash for AdmitDevice");
                }
                if loro_e2ee::loro_e2ee_core::protocol::ledger::possession_digest(&ev_bytes, &profile) != expected_digest {
                    return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "evidence digest mismatch");
                }
            }
            let Some(ws) = guard.workspaces.get_mut(&ws_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing ws");
            };
            if ws.record_hashes.last().map(String::as_str) != Some(prev_hash.as_str()) {
                return mock_convex_ok(json!({ "status": "conflict", "recordHash": rec_hash }));
            }
            let start_idx = ws.records.len();
            ws.records.push(rec_bytes.clone());
            ws.record_hashes.push(rec_hash.clone());
            let genesis_hash = ws.genesis_hash.clone();
            let total_len = ws.records.len();
            guard.seen_append_requests.insert((ws_id.clone(), req_id), (rec_bytes, rec_hash.clone()));
            mock_convex_ok(json!({
                "status": "committed",
                "recordHash": rec_hash,
                "historyPage": {
                    "workspaceId": ws_id,
                    "genesisHash": genesis_hash,
                    "checkpoint": { "headHash": rec_hash, "length": total_len },
                    "startIndex": start_idx,
                    "recordsHex": [rec_hex],
                    "position": format!("p1:{ws_id}:{total_len}"),
                    "nextCursor": null,
                }
            }))
        }
        "e2eeAccountPairing:submit" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("").to_string();
            let req_id = format!("pair-req-{}", guard.account_pairings.len() + 1);
            let now = guard.server_time_ms;
            let entry = MockAccountPairing {
                request_id: req_id.clone(),
                status: "pending".to_string(),
                device_name: args.get("deviceName").and_then(Value::as_str).unwrap_or("device").to_string(),
                requested_at: now,
                expires_at: args.get("expiresAt").and_then(Value::as_u64).unwrap_or(now),
                lookup_id: lookup_id.clone(),
                request_hex: args.get("requestHex").and_then(Value::as_str).unwrap_or("").to_string(),
                request_tag_hex: args.get("requestTagHex").and_then(Value::as_str).unwrap_or("").to_string(),
                workspaces: args.get("workspaces").cloned().unwrap_or_else(|| json!([])),
                approvals: Vec::new(),
            };
            let reply = json!({
                "requestId": entry.request_id,
                "status": entry.status,
                "deviceName": entry.device_name,
                "approximateLocation": null,
                "requestedAt": entry.requested_at,
                "expiresAt": entry.expires_at,
            });
            guard.account_pairings.insert(lookup_id, entry);
            mock_convex_ok(reply)
        }
        "e2eeAccountPairing:pending" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let list: Vec<Value> = guard
                .account_pairings
                .values()
                .filter(|p| p.status == "pending")
                .map(|p| {
                    json!({
                        "requestId": p.request_id,
                        "status": p.status,
                        "deviceName": p.device_name,
                        "approximateLocation": null,
                        "requestedAt": p.requested_at,
                        "expiresAt": p.expires_at,
                    })
                })
                .collect();
            mock_convex_ok(Value::Array(list))
        }
        "e2eeAccountPairing:read" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
            let Some(p) = guard.account_pairings.get(lookup_id) else {
                return mock_convex_ok(Value::Null);
            };
            mock_convex_ok(json!({
                "requestId": p.request_id,
                "status": p.status,
                "deviceName": p.device_name,
                "approximateLocation": null,
                "requestedAt": p.requested_at,
                "expiresAt": p.expires_at,
                "lookupId": p.lookup_id,
                "requestHex": p.request_hex,
                "requestTagHex": p.request_tag_hex,
                "workspaces": p.workspaces,
            }))
        }
        "e2eeAccountPairing:decline" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let req_id = args.get("requestId").and_then(Value::as_str).unwrap_or("");
            if let Some(p) = guard.account_pairings.values_mut().find(|p| p.request_id == req_id) {
                p.status = "declined".to_string();
                mock_convex_ok(json!({ "status": "declined" }))
            } else {
                mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing request")
            }
        }
        "e2eeAccountPairing:publish" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
            let invs = args.get("invitations").and_then(Value::as_array).cloned().unwrap_or_default();
            for inv in &invs {
                if inv.get("credential").and_then(Value::as_str) != Some(expected_cred.as_str()) {
                    return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_invalid_credential", "bad invitation credential");
                }
                if inv.get("deviceId").is_some() || inv.get("epoch").is_some() {
                    return mock_convex_e2ee_err(StatusCode::BAD_REQUEST, "INVALID_INPUT", "ArgumentValidationError: unexpected deviceId/epoch");
                }
            }
            let now = guard.server_time_ms;
            let Some(p) = guard.account_pairings.get_mut(lookup_id) else {
                return mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", "missing request");
            };
            p.status = "approved".to_string();
            let mut delivered = Vec::new();
            let approval_invs: Vec<Value> = invs
                .iter()
                .map(|inv| {
                    let ws_id = inv.get("workspaceId").and_then(Value::as_str).unwrap_or("").to_string();
                    let genesis = inv.get("genesisHash").and_then(Value::as_str).unwrap_or("").to_string();
                    let mailbox_preview = inv.get("delivery").map(|d| {
                        delivered.push(ws_id.clone());
                        let frame_hex = d.get("frameHex").and_then(Value::as_str).unwrap_or("").to_string();
                        let sender = loro_e2ee::from_hex(&frame_hex)
                            .ok()
                            .and_then(|raw| loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing(&raw).ok())
                            .map(|r| loro_e2ee::to_lower_hex(&r.sender_device_id))
                            .unwrap_or_default();
                        json!({
                            "epoch": 0,
                            "items": [{ "sender": sender, "frameHex": frame_hex }],
                            "next": null,
                            "slot": { "genesis": genesis, "epoch": 0, "recipient": "00".repeat(32), "revision": 1, "status": "EnvelopeStored" },
                        })
                    });
                    json!({
                        "workspaceId": ws_id,
                        "genesisHash": genesis,
                        "admissionRecordHex": inv.get("admissionRecordHex"),
                        "mailboxPreview": mailbox_preview,
                    })
                })
                .collect();
            p.approvals.push(json!({
                "approvalHex": args.get("approvalHex"),
                "approvalTagHex": args.get("approvalTagHex"),
                "invitations": approval_invs,
                "publishedAt": now,
            }));
            mock_convex_ok(json!({ "status": "published", "deliveredWorkspaces": delivered }))
        }
        "e2eeAccountPairing:claim" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let lookup_id = args.get("lookupId").and_then(Value::as_str).unwrap_or("");
            let Some(p) = guard.account_pairings.get(lookup_id) else {
                return mock_convex_ok(Value::Null);
            };
            mock_convex_ok(json!({ "status": p.status, "approvals": p.approvals }))
        }
        "e2eeEpochStaging:stageGroup" => {
            guard.stage_calls += 1;
            if args.get("credential").and_then(Value::as_str) != Some(expected_cred.as_str()) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_invalid_credential", "bad credential");
            }
            let group = args.get("group").cloned().unwrap_or(Value::Null);
            let key = format!(
                "{}:{}:{}:{}",
                group.get("genesis").and_then(Value::as_str).unwrap_or(""),
                group.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                group.get("commitment").and_then(Value::as_str).unwrap_or(""),
                group.get("recordHash").and_then(Value::as_str).unwrap_or("")
            );
            guard.staged_groups.insert(key, group.clone());
            mock_convex_ok(json!({ "ok": true, "group": group }))
        }
        "e2eeEpochStaging:readGroup" => {
            if args.get("credential").and_then(Value::as_str) != Some(expected_cred.as_str()) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_invalid_credential", "bad credential");
            }
            let k = args.get("key").cloned().unwrap_or(Value::Null);
            let key = format!(
                "{}:{}:{}:{}",
                k.get("genesis").and_then(Value::as_str).unwrap_or(""),
                k.get("epoch").and_then(Value::as_u64).unwrap_or(0),
                k.get("commitment").and_then(Value::as_str).unwrap_or(""),
                k.get("recordHash").and_then(Value::as_str).unwrap_or("")
            );
            mock_convex_ok(guard.staged_groups.get(&key).cloned().unwrap_or(Value::Null))
        }
        "e2eeMailbox:put" => {
            guard.mailbox_put_calls += 1;
            if args.get("credential").and_then(Value::as_str) != Some(expected_cred.as_str()) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_invalid_credential", "bad credential");
            }
            let id = args.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let frame_hex = args.get("frameHex").and_then(Value::as_str).unwrap_or("").to_string();
            let frame_bytes = loro_e2ee::from_hex(&frame_hex).expect("frame hex");
            let routing = loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing(&frame_bytes).expect("routing");
            let genesis_hex = loro_e2ee::to_lower_hex(&routing.genesis);
            let sender_hex = loro_e2ee::to_lower_hex(&routing.sender_device_id);
            let recipient_hex = loro_e2ee::to_lower_hex(&routing.recipient_device_id);
            let bucket = guard.mailboxes.entry((genesis_hex.clone(), routing.epoch, recipient_hex.clone())).or_default();
            if !bucket.iter().any(|item| item.id == id) {
                bucket.push(MockMailboxItem { id, sender: sender_hex, frame_hex: frame_hex.clone() });
            }
            mock_convex_ok(json!({
                "frameHex": frame_hex,
                "slot": { "genesis": genesis_hex, "epoch": routing.epoch, "recipient": recipient_hex, "revision": 1, "status": "EnvelopeStored" }
            }))
        }
        "e2eeMailbox:fetch" => {
            if args.get("credential").and_then(Value::as_str) != Some(expected_cred.as_str()) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_invalid_credential", "bad credential");
            }
            let epoch = args.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
            let ws_id = args.get("workspaceId").and_then(Value::as_str).unwrap_or("");
            let genesis_hex = guard.workspaces.get(ws_id).map(|w| w.genesis_hash.clone()).unwrap_or_default();
            let items: Vec<Value> = guard
                .mailboxes
                .iter()
                .filter(|((g, ep, _), _)| g == &genesis_hex && *ep == epoch)
                .flat_map(|(_, list)| list.iter())
                .map(|item| json!({ "sender": item.sender, "frameHex": item.frame_hex }))
                .collect();
            mock_convex_ok(json!({ "items": items, "next": null }))
        }
        "e2eeRecoveryVault:putImmutable" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let vault_id = args.get("vaultId").and_then(Value::as_str).unwrap_or("").to_string();
            let entry = args.get("entry").cloned().unwrap_or(Value::Null);
            let entry_id = entry.get("entryId").and_then(Value::as_str).unwrap_or("").to_string();
            guard.vaults.entry(vault_id).or_default().entries.insert(entry_id, entry);
            mock_convex_ok(json!({ "ok": true }))
        }
        "e2eeRecoveryVault:readEntry" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let vault_id = args.get("vaultId").and_then(Value::as_str).unwrap_or("");
            let entry_id = args.get("entryId").and_then(Value::as_str).unwrap_or("");
            mock_convex_ok(guard.vaults.get(vault_id).and_then(|v| v.entries.get(entry_id)).cloned().unwrap_or(Value::Null))
        }
        "e2eeRecoveryVault:readIndex" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let vault_id = args.get("vaultId").and_then(Value::as_str).unwrap_or("");
            mock_convex_ok(guard.vaults.get(vault_id).and_then(|v| v.index.as_ref().map(|(_, idx)| idx.clone())).unwrap_or(Value::Null))
        }
        "e2eeRecoveryVault:compareAndSwapIndex" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let vault_id = args.get("vaultId").and_then(Value::as_str).unwrap_or("").to_string();
            let expected = args.get("expected").cloned().unwrap_or(Value::Null);
            let next = args.get("next").cloned().unwrap_or(Value::Null);
            let next_rev = next.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let next_dto: loro_e2ee::RecoveryVaultCiphertextDto = serde_json::from_value(next.clone()).expect("vault dto");
            let next_digest = next_dto.digest_hex().expect("digest");
            let vault = guard.vaults.entry(vault_id).or_default();
            let matches = match (&vault.index, expected.is_null()) {
                (None, true) => true,
                (Some((rev, dig, _)), false) => {
                    expected.get("revision").and_then(Value::as_u64) == Some(*rev)
                        && expected.get("digest").and_then(Value::as_str) == Some(dig.as_str())
                }
                _ => false,
            };
            if !matches {
                return mock_convex_ok(json!({ "outcome": "Conflict" }));
            }
            vault.index = Some((next_rev, next_digest, next));
            mock_convex_ok(json!({ "outcome": "Committed" }))
        }
        "e2eeRecoveryVault:deleteUnreferenced" => {
            if !check_mock_bearer(&headers, &expected_bearer) {
                return mock_convex_e2ee_err(StatusCode::UNAUTHORIZED, "e2ee_unauthorized", "unauthorized");
            }
            let vault_id = args.get("vaultId").and_then(Value::as_str).unwrap_or("");
            let entry_id = args.get("entryId").and_then(Value::as_str).unwrap_or("");
            if let Some(vault) = guard.vaults.get_mut(vault_id) {
                vault.entries.remove(entry_id);
            }
            mock_convex_ok(json!({ "ok": true }))
        }
        other => mock_convex_e2ee_err(StatusCode::NOT_FOUND, "NOT_FOUND", &format!("unknown {other}")),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn convex_e2ee_backend_pairing_ledger_staging_mailbox_and_fail_closed_contracts() {
    use lody_backend::{ConvexE2eeBackend, E2eeWorkspaceCreateRequestDto};
    use lody_core::{BackendCapabilities, ServerId, ServerProfile, WellKnownDiscoveryDoc};
    use lody_ports::CapabilitySet;
    use loro_e2ee::{
        BackendError, DirectKeyringSync, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig, E2eeStore,
        MemE2eeStore, MemKekCustody, MockE2eeClock, RecoveryVaultCasOutcome,
        RecoveryVaultCiphertextDto, RecoveryVaultIndexVersionDto, RotationKind, SimControlCloud,
        SignedSnapshotRecord, StageToken,
    };

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let device_cred = "ab".repeat(32);

    let state = Arc::new(parking_lot::Mutex::new(MockConvexE2eeState {
        expected_bearer: "bearer-acct-1".to_string(),
        expected_credential: device_cred.clone(),
        server_time_ms: 1_760_000_000_000,
        ..MockConvexE2eeState::default()
    }));
    let app = Router::new()
        .route("/api/query", post(mock_e2ee_convex_rpc))
        .route("/api/mutation", post(mock_e2ee_convex_rpc))
        .route("/api/action", post(mock_e2ee_convex_rpc))
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move { drop(axum::serve(listener, app).await); });

    let profile = ServerProfile {
        server_id: ServerId("test-e2ee-cloud".to_string()),
        server_origin: origin.clone(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "test-e2ee-cloud".to_string(),
            control_api_url: origin.clone(),
            auth_issuer_url: origin.clone(),
            site_origin: Some(origin.clone()),
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities {
                features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                rpc_secret_v2: true,
            },
        },
        network: BackendNetworkPolicy::default(),
    };

    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let ws_id = "ws-cloud-1".to_string();

    // Seed Peer A custody + signed genesis/capabilities via core, then publish via Convex HTTP.
    let setup_cloud = Arc::new(SimControlCloud::default());
    let store_a = Arc::new(MemE2eeStore::new());
    let kek_a = Arc::new(MemKekCustody::new("test-kek-a"));
    let keyring_a = Arc::new(DirectKeyringSync::new());
    let e2ee_clock = Arc::new(MockE2eeClock::new(1_760_000_000_000));
    let mut setup_cfg = E2eeRuntimeConfig::new(
        profile.server_id.as_str(),
        ws_id.clone(),
        Arc::clone(&setup_cloud) as Arc<dyn E2eeBackend>,
        Arc::clone(&store_a) as Arc<dyn E2eeStore>,
        Arc::clone(&kek_a) as Arc<dyn loro_e2ee::KekCustody>,
        Arc::clone(&keyring_a) as Arc<dyn loro_e2ee::KeyringSync>,
    );
    setup_cfg.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
    let setup_rt = E2eeRuntime::new(setup_cfg);
    let user_id = [0x11u8; 32];
    let member_id = [0x22u8; 16];
    let group_id = setup_rt.create_group(user_id, member_id).await.expect("create_group");
    let setup_page = setup_cloud.fetch_ledger_events(&group_id, 0, 10).await.expect("setup ledger");
    let genesis_cbor = setup_page.events[0].signed_event_cbor.clone();
    let caps_cbor = setup_page.events[1].signed_event_cbor.clone();

    let backend_a = Arc::new(
        ConvexE2eeBackend::from_profile(
            profile.clone(),
            ws_id.clone(),
            Some("bearer-acct-1".to_string()),
            Some(device_cred.clone()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("backend_a"),
    );

    let debug_str = format!("{backend_a:?}");
    assert!(!debug_str.contains("bearer-acct-1"));
    assert!(!debug_str.contains(&device_cred));

    assert!(matches!(
        backend_a.append_ledger_event(&group_id, 0, genesis_cbor.clone()).await,
        Err(BackendError::Unsupported(_))
    ));

    let create_res = backend_a
        .create_workspace(&E2eeWorkspaceCreateRequestDto {
            account_id: "acct-1".to_string(),
            name: "Cloud E2EE".to_string(),
            slug: "cloud-e2ee".to_string(),
            request_id: "req-create-1".to_string(),
            genesis_record_hex: loro_e2ee::to_lower_hex(&genesis_cbor),
            device_credential_hash: "cd".repeat(32),
            developer_mode: true,
        })
        .await
        .expect("create_workspace");
    assert_eq!(create_res.workspace_id, ws_id);

    let caps_receipt = backend_a.append_ledger_event(&group_id, 1, caps_cbor.clone()).await.expect("append caps");
    assert_eq!(caps_receipt.seq, 2);
    // Idempotent retry of same requestId + recordBytes must succeed.
    assert_eq!(
        backend_a.append_ledger_event(&group_id, 1, caps_cbor).await.expect("idempotent retry").seq,
        2
    );
    assert_eq!(backend_a.describe_workspace().await.expect("describe")["contentMode"], "e2ee");
    assert_eq!(backend_a.ledger_head().await.expect("ledgerHead").checkpoint.length, 2);

    let mut cfg_a = E2eeRuntimeConfig::new(
        profile.server_id.as_str(),
        ws_id.clone(),
        Arc::clone(&backend_a) as Arc<dyn E2eeBackend>,
        Arc::clone(&store_a) as Arc<dyn E2eeStore>,
        Arc::clone(&kek_a) as Arc<dyn loro_e2ee::KekCustody>,
        Arc::clone(&keyring_a) as Arc<dyn loro_e2ee::KeyringSync>,
    );
    cfg_a.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
    let rt_a = E2eeRuntime::for_group(cfg_a, group_id);
    rt_a.unlock().await.expect("unlock Peer A");

    let backend_b = Arc::new(
        ConvexE2eeBackend::from_profile(
            profile.clone(),
            ws_id.clone(),
            Some("bearer-acct-1".to_string()),
            Some(device_cred.clone()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("backend_b"),
    );
    let mut cfg_b = E2eeRuntimeConfig::new(
        profile.server_id.as_str(),
        ws_id.clone(),
        Arc::clone(&backend_b) as Arc<dyn E2eeBackend>,
        Arc::new(MemE2eeStore::new()),
        Arc::new(MemKekCustody::new("test-kek-b")),
        Arc::new(DirectKeyringSync::new()),
    );
    cfg_b.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
    let rt_b = E2eeRuntime::for_group(cfg_b, group_id);

    // Account pairing: initiate -> list_pending -> approve (AdmitDevice + evidenceHex + publish) -> complete.
    let pending_session = rt_b.initiate_pairing("acct-1", "Peer-B", member_id, 300_000).await.expect("initiate_pairing");
    let pending_list = rt_a.list_pending_pairings().await.expect("list_pending_pairings");
    assert_eq!(pending_list.len(), 1);
    let admitted_dev_id = rt_a.approve_pairing(&pending_session.pairing_code).await.expect("approve_pairing");
    assert_eq!(admitted_dev_id, pending_session.device_id);

    let completed_snap = rt_b.complete_pairing(&pending_session, user_id, member_id).await.expect("complete_pairing");
    assert_eq!(completed_snap.epoch, 0);
    assert_eq!(completed_snap.devices.len(), 2);

    // Multi-page cursor pagination (`limit = 1` exercises `history_cursors`).
    let p1 = backend_b.fetch_ledger_events(&group_id, 0, 1).await.expect("page 1");
    assert!(p1.has_more);
    assert_eq!(p1.events.len(), 1);
    let p2 = backend_b.fetch_ledger_events(&group_id, 1, 1).await.expect("page 2");
    assert!(p2.has_more);
    assert_eq!(p2.events[0].seq, 2);

    // Epoch rotation -> stageGroup + appendRecord + mailbox:put -> Peer B sync_ledger + fetch_envelopes.
    let new_epoch = rt_a.rotate_epoch(RotationKind::PublishEpoch).await.expect("rotate_epoch");
    assert_eq!(new_epoch, 1);
    let b_snap = rt_b.sync_ledger().await.expect("Peer B sync_ledger");
    assert_eq!(b_snap.epoch, 1);

    let mut env_cursor = None;
    let mut fetched_envelopes = Vec::new();
    loop {
        let page = backend_b.fetch_envelopes(&group_id, &admitted_dev_id, env_cursor.as_deref()).await.expect("fetch_envelopes");
        fetched_envelopes.extend(page.envelopes);
        match page.next_cursor {
            Some(c) => env_cursor = Some(c),
            None => break,
        }
    }
    assert!(fetched_envelopes.iter().any(|e| e.epoch == 1));

    // Recovery Vault v1 CAS contract.
    let entry_dto = RecoveryVaultCiphertextDto {
        entry_id: "entry-1".to_string(),
        revision: 1,
        ciphertext: "deadbeef".to_string(),
    };
    backend_a.vault_put_entry("vault-1", entry_dto.clone()).await.expect("vault_put_entry");
    assert_eq!(backend_a.vault_read_entry("vault-1", "entry-1").await.expect("read_entry"), Some(entry_dto));
    let idx1 = RecoveryVaultCiphertextDto { entry_id: "index".to_string(), revision: 1, ciphertext: "cafebabe".to_string() };
    let idx1_digest = idx1.digest_hex().expect("idx1 digest");
    assert_eq!(backend_a.vault_cas_index("vault-1", None, idx1, vec!["entry-1".to_string()]).await.expect("cas1"), RecoveryVaultCasOutcome::Committed);
    let idx2 = RecoveryVaultCiphertextDto { entry_id: "index".to_string(), revision: 2, ciphertext: "faceb00c".to_string() };
    assert_eq!(backend_a.vault_cas_index("vault-1", None, idx2.clone(), vec!["entry-1".to_string()]).await.expect("cas stale"), RecoveryVaultCasOutcome::Conflict);
    assert_eq!(
        backend_a.vault_cas_index("vault-1", Some(RecoveryVaultIndexVersionDto { revision: 1, digest: idx1_digest }), idx2.clone(), Vec::new()).await.expect("cas2"),
        RecoveryVaultCasOutcome::Committed
    );
    backend_a.vault_delete_entry("vault-1", "entry-1", RecoveryVaultIndexVersionDto { revision: 2, digest: idx2.digest_hex().expect("idx2 digest") }).await.expect("delete_entry");
    assert_eq!(backend_a.vault_read_entry("vault-1", "entry-1").await.expect("deleted"), None);

    // Fail-closed: unsupported upstream gaps, missing credentials, and 560 revocations.
    assert!(matches!(backend_a.fetch_latest_snapshot(&group_id).await, Err(BackendError::Unsupported(_))));
    assert!(matches!(backend_a.publish_snapshot(&group_id, SignedSnapshotRecord { seq: 1, snapshot_cbor: vec![1] }).await, Err(BackendError::Unsupported(_))));
    assert!(matches!(backend_a.ack_envelopes(&group_id, &admitted_dev_id, &["e1".to_string()]).await, Err(BackendError::Unsupported(_))));
    assert!(matches!(backend_a.abort_staged_epoch(&group_id, &StageToken("t".to_string())).await, Err(BackendError::Unsupported(_))));
    assert!(matches!(backend_a.pairing_withdraw("lookup-1").await, Err(BackendError::Unsupported(_))));

    let unauth = ConvexE2eeBackend::from_profile(profile, ws_id, None, None, Arc::clone(&clock) as Arc<dyn ClockPort>).expect("unauth");
    assert!(matches!(unauth.pairing_list_pending().await, Err(BackendError::Unauthorized(_))));
    assert!(matches!(unauth.fetch_envelopes(&group_id, &admitted_dev_id, None).await, Err(BackendError::Unauthorized(_))));

    state.lock().inject_revoked_once = true;
    assert!(matches!(backend_a.fetch_ledger_events(&group_id, 0, 10).await, Err(BackendError::Unauthorized(_))));

    {
        let guard = state.lock();
        assert!(guard.append_calls >= 3);
        assert!(guard.history_calls >= 4);
        assert_eq!(guard.stage_calls, 1);
        assert!(guard.mailbox_put_calls >= 2);
    }

    server.abort();
}
