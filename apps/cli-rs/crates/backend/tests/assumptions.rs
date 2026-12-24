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

#[path = "assumptions/roost_transport.rs"]
mod roost_transport;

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

async fn wait_watch_advancing_virtual(
    rx: &mut tokio::sync::watch::Receiver<u32>,
    min: u32,
    step: Duration,
    max_secs: u64,
) {
    if *rx.borrow() >= min {
        return;
    }
    let mut guard = WallGuard::new(max_secs);
    while *rx.borrow() < min && !guard.is_timed_out() {
        if *rx.borrow_and_update() >= min {
            break;
        }
        advance_virtual(step).await;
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
            _ = tokio::time::sleep(Duration::from_millis(5)) => {}
        }
    }
    assert!(
        *rx.borrow() >= min,
        "timed out waiting for watch >= {min} while advancing virtual time, current={}",
        *rx.borrow()
    );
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
                    gitlab_base_url: None,
                    gitlab_repo_path: None,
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
    Json(json!({
        "status": "success",
        "value": { "success": true, "existing": true, "sharedWithTeam": false }
    }))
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
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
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
    wait_watch_advancing_virtual(
        &mut meta_import_failed_rx,
        1,
        Duration::from_millis(2_050),
        30,
    )
    .await;

    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    wait_watch_advancing_virtual(&mut meta_import_ok_rx, 1, Duration::from_millis(4_050), 30).await;

    wait_http_idle(&state.in_flight_http, &mut http_idle_rx, 30).await;
    wait_watch_advancing_virtual(&mut sse_offset_10_rx, 1, Duration::from_millis(4_050), 30).await;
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

#[tokio::test(flavor = "current_thread")]
async fn cloud_bridge_syncs_schedule_registry_and_docs_and_resets_generation_on_sse_disconnect() {
    use lody_ports::{
        RemoteCatalogBootstrap, RemoteCatalogWorkspace, RemoteRoomConnectionSyncStatus,
    };
    use std::collections::BTreeMap;
    use std::sync::atomic::AtomicU64;

    struct ScheduleSyncPort {
        next_gen: AtomicU64,
        generations: parking_lot::Mutex<BTreeMap<(String, DataPlaneRoom), (u64, bool)>>,
    }

    impl ScheduleSyncPort {
        fn new() -> Self {
            Self {
                next_gen: AtomicU64::new(1),
                generations: parking_lot::Mutex::new(BTreeMap::new()),
            }
        }
    }

    impl DataPlaneSyncPort for ScheduleSyncPort {
        fn export_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                payload: None,
                server_version: None,
            })
        }

        fn import_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _payload: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn flock_scan_prefix(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            prefix: &[&str],
        ) -> PortResult<Vec<(Vec<String>, Value)>> {
            if workspace_id.0 == "ws_sched"
                && matches!(room, DataPlaneRoom::FlockDoc { flock_doc_id } if flock_doc_id == "ws_sched:sr")
                && prefix == ["schedule"]
            {
                return Ok(vec![(
                    vec!["schedule".to_string(), "sched-1".to_string()],
                    json!({
                        "scheduleId": "sched-1",
                        "machineId": "m-sched-1"
                    }),
                )]);
            }
            Ok(Vec::new())
        }

        fn clear_remote_workspace_bootstrap(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
            self.generations
                .lock()
                .retain(|(ws, _), _| ws != &workspace_id.0);
            Ok(())
        }

        fn begin_remote_room_sync_generation(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
        ) -> PortResult<u64> {
            let gen_token = self.next_gen.fetch_add(1, Ordering::SeqCst);
            self.generations
                .lock()
                .insert((workspace_id.0.clone(), room.clone()), (gen_token, false));
            Ok(gen_token)
        }

        fn mark_remote_room_connection_synced(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            generation: u64,
        ) -> PortResult<bool> {
            if generation == 0 {
                return Ok(false);
            }
            let mut guard = self.generations.lock();
            if let Some(entry) = guard.get_mut(&(workspace_id.0.clone(), room.clone()))
                && entry.0 == generation
            {
                entry.1 = true;
                return Ok(true);
            }
            Ok(false)
        }

        fn remote_room_connection_sync_status(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
        ) -> PortResult<RemoteRoomConnectionSyncStatus> {
            match self
                .generations
                .lock()
                .get(&(workspace_id.0.clone(), room.clone()))
                .copied()
            {
                None => Ok(RemoteRoomConnectionSyncStatus::Unmanaged),
                Some((generation, false)) => {
                    Ok(RemoteRoomConnectionSyncStatus::Syncing { generation })
                }
                Some((generation, true)) => {
                    Ok(RemoteRoomConnectionSyncStatus::Synced { generation })
                }
            }
        }
    }

    struct SchedServerState {
        origin: String,
        sr_boot_tx: tokio::sync::watch::Sender<u32>,
        sr_boot_count: AtomicU32,
        doc_boot_tx: tokio::sync::watch::Sender<u32>,
        doc_boot_count: AtomicU32,
        sr_sse_attempts: AtomicU32,
        doc_sse_attempts: AtomicU32,
        sr_sse_attempt_tx: tokio::sync::watch::Sender<u32>,
        doc_sse_attempt_tx: tokio::sync::watch::Sender<u32>,
        allow_sse_1_rx: tokio::sync::watch::Receiver<bool>,
        allow_sse_2_rx: tokio::sync::watch::Receiver<bool>,
    }

    async fn sched_query(Json(_body): Json<ConvexCallBody>) -> Json<Value> {
        Json(json!({
            "status": "success",
            "value": {
                "valid": true,
                "userId": "user_sched_1",
                "workspaces": [{
                    "id": "ws_sched",
                    "name": "Sched WS",
                    "slug": "sched",
                    "role": "owner",
                    "contentMode": "plaintext"
                }]
            }
        }))
    }

    async fn sched_mint(State(st): State<Arc<SchedServerState>>) -> Json<Value> {
        Json(json!({
            "token": "tok_sched_1",
            "gatewayBaseUrl": format!("{}/gw", st.origin),
            "expiresIn": 3600
        }))
    }

    async fn sched_stream_get(
        State(st): State<Arc<SchedServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<HarnessStreamQuery>,
    ) -> (HeaderMap, String) {
        if q.live.as_deref() == Some("sse") {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            let is_sr = stream_id.ends_with(":sr");
            let is_doc = stream_id.ends_with(":schedule:sched-1");
            if is_sr || is_doc {
                let attempt = if is_sr {
                    let n = st.sr_sse_attempts.fetch_add(1, Ordering::SeqCst) + 1;
                    let _delivered = st.sr_sse_attempt_tx.send(n).is_ok();
                    n
                } else {
                    let n = st.doc_sse_attempts.fetch_add(1, Ordering::SeqCst) + 1;
                    let _delivered = st.doc_sse_attempt_tx.send(n).is_ok();
                    n
                };
                if attempt == 1 {
                    let mut rx = st.allow_sse_1_rx.clone();
                    drop(rx.wait_for(|v| *v).await);
                    return (
                        h,
                        "event: control\ndata: {\"streamNextOffset\":\"00000000000000000001\",\"upToDate\":true}\n\n"
                            .to_string(),
                    );
                }
                let mut rx = st.allow_sse_2_rx.clone();
                drop(rx.wait_for(|v| *v).await);
                return (
                    h,
                    "event: control\ndata: {\"streamNextOffset\":\"00000000000000000002\",\"upToDate\":true}\n\n"
                        .to_string(),
                );
            }
            return (h, ":ok\n\n".to_string());
        }

        if stream_id.ends_with(":sr") {
            let n = st.sr_boot_count.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.sr_boot_tx.send(n).is_ok();
        } else if stream_id.ends_with(":schedule:sched-1") {
            let n = st.doc_boot_count.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.doc_boot_tx.send(n).is_ok();
        }
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        (h, String::new())
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let (sr_boot_tx, mut sr_boot_rx) = tokio::sync::watch::channel(0u32);
    let (doc_boot_tx, mut doc_boot_rx) = tokio::sync::watch::channel(0u32);
    let (sr_sse_attempt_tx, mut sr_sse_attempt_rx) = tokio::sync::watch::channel(0u32);
    let (doc_sse_attempt_tx, mut doc_sse_attempt_rx) = tokio::sync::watch::channel(0u32);
    let (allow_sse_1_tx, allow_sse_1_rx) = tokio::sync::watch::channel(false);
    let (allow_sse_2_tx, allow_sse_2_rx) = tokio::sync::watch::channel(false);

    let state = Arc::new(SchedServerState {
        origin: origin.clone(),
        sr_boot_tx,
        sr_boot_count: AtomicU32::new(0),
        doc_boot_tx,
        doc_boot_count: AtomicU32::new(0),
        sr_sse_attempts: AtomicU32::new(0),
        doc_sse_attempts: AtomicU32::new(0),
        sr_sse_attempt_tx,
        doc_sse_attempt_tx,
        allow_sse_1_rx,
        allow_sse_2_rx,
    });

    let app = Router::new()
        .route("/api/query", post(sched_query))
        .route("/api/mutation", post(harness_mutation))
        .route("/api/time", get(harness_time))
        .route("/api/loro-streams/token", post(sched_mint))
        .route("/gw/ds/lody/{stream_id}/bootstrap", get(sched_stream_get))
        .route(
            "/gw/ds/lody/{stream_id}",
            get(sched_stream_get)
                .post(|| async { StatusCode::OK })
                .put(|| async { StatusCode::OK }),
        )
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_sched", "user": { "id": "user_sched_1" } }).to_string(),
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
    let sync_port = Arc::new(ScheduleSyncPort::new());
    let (event_tx, mut event_rx) =
        tokio::sync::mpsc::unbounded_channel::<(DataPlaneRoom, RemoteRoomConnectionSyncStatus)>();
    let sync_for_cb = Arc::clone(&sync_port);

    let handle = bridge
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: temp.path().to_path_buf(),
            machine_id: "m-sched-1".to_string(),
            default_machine_name: "SchedMac".to_string(),
            os: "macos".to_string(),
            cli_version: "0.1.0".to_string(),
            bootstrap: RemoteCatalogBootstrap {
                user_id: "user_sched_1".to_string(),
                machine_name: Some("SchedMac".to_string()),
                workspaces: vec![RemoteCatalogWorkspace {
                    workspace_id: "ws_sched".to_string(),
                    name: "Sched WS".to_string(),
                    slug: "sched".to_string(),
                    role: "owner".to_string(),
                }],
            },
            sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            local_push_sink: Arc::new(NoopPushSink),
            room_changed_notifier: Arc::new(move |ws, room| {
                let status = sync_for_cb
                    .remote_room_connection_sync_status(ws, room)
                    .unwrap_or(RemoteRoomConnectionSyncStatus::Unmanaged);
                drop(event_tx.send((room.clone(), status)));
            }),
            machine_monitor_sampler: None,
            clock: Arc::new(VirtualClock::new(1_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .expect("start bridge");

    wait_watch_at_least(&mut sr_boot_rx, 1, 15).await;
    wait_watch_at_least(&mut doc_boot_rx, 1, 15).await;
    wait_watch_at_least(&mut sr_sse_attempt_rx, 1, 15).await;
    wait_watch_at_least(&mut doc_sse_attempt_rx, 1, 15).await;

    let ws = WorkspaceId("ws_sched".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: "ws_sched:sr".to_string(),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched-1".to_string(),
    };

    assert!(matches!(
        sync_port.remote_room_connection_sync_status(&ws, &sr_room),
        Ok(RemoteRoomConnectionSyncStatus::Syncing { .. })
    ));
    assert!(matches!(
        sync_port.remote_room_connection_sync_status(&ws, &doc_room),
        Ok(RemoteRoomConnectionSyncStatus::Syncing { .. })
    ));

    // Connection 1 receives SSE control catch-up -> marks current generation Synced.
    let _sent = allow_sse_1_tx.send(true);
    let mut sr_gen1 = None;
    let mut doc_gen1 = None;
    while sr_gen1.is_none() || doc_gen1.is_none() {
        let (room, status) = tokio::time::timeout(Duration::from_secs(10), event_rx.recv())
            .await
            .expect("sync event timeout")
            .expect("event channel open");
        if room == sr_room
            && let RemoteRoomConnectionSyncStatus::Synced { generation } = status
        {
            sr_gen1 = Some(generation);
        }
        if room == doc_room
            && let RemoteRoomConnectionSyncStatus::Synced { generation } = status
        {
            doc_gen1 = Some(generation);
        }
    }
    let sr_gen1 = sr_gen1.unwrap();
    let doc_gen1 = doc_gen1.unwrap();

    // After SSE 1 EOF, advance virtual time past initial reconnect backoff and wait for SSE 2 to open.
    advance_virtual(Duration::from_millis(2_000)).await;
    wait_watch_at_least(&mut sr_sse_attempt_rx, 2, 15).await;
    wait_watch_at_least(&mut doc_sse_attempt_rx, 2, 15).await;

    // While disconnected / reconnecting before SSE 2 control arrives, gate must report Syncing (new gen).
    match sync_port.remote_room_connection_sync_status(&ws, &sr_room) {
        Ok(RemoteRoomConnectionSyncStatus::Syncing { generation }) => {
            assert!(generation > sr_gen1);
        }
        other => panic!("expected Syncing after :sr disconnect, got {other:?}"),
    }
    match sync_port.remote_room_connection_sync_status(&ws, &doc_room) {
        Ok(RemoteRoomConnectionSyncStatus::Syncing { generation }) => {
            assert!(generation > doc_gen1);
        }
        other => panic!("expected Syncing after schedule doc disconnect, got {other:?}"),
    }
    assert!(
        !sync_port
            .mark_remote_room_connection_synced(&ws, &sr_room, sr_gen1)
            .unwrap(),
        "stale generation must not authorize after disconnect"
    );

    // Release SSE 2 control -> new generation transitions to Synced.
    let _sent = allow_sse_2_tx.send(true);
    let mut sr_gen2 = None;
    let mut doc_gen2 = None;
    while sr_gen2.is_none() || doc_gen2.is_none() {
        let (room, status) = tokio::time::timeout(Duration::from_secs(10), event_rx.recv())
            .await
            .expect("reconnect sync event timeout")
            .expect("event channel open");
        if room == sr_room
            && let RemoteRoomConnectionSyncStatus::Synced { generation } = status
            && generation > sr_gen1
        {
            sr_gen2 = Some(generation);
        }
        if room == doc_room
            && let RemoteRoomConnectionSyncStatus::Synced { generation } = status
            && generation > doc_gen1
        {
            doc_gen2 = Some(generation);
        }
    }

    handle.shutdown();
    server.abort();
}

#[tokio::test]
async fn cloud_bridge_requires_explicit_up_to_date_true_before_marking_synced() {
    use lody_ports::{
        RemoteCatalogBootstrap, RemoteCatalogWorkspace, RemoteRoomConnectionSyncStatus,
        RemoteSyncBridge,
    };
    use std::collections::BTreeMap;
    use std::sync::atomic::AtomicU64;
    use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, AsyncWriteExt as _, BufReader};

    struct MultiFrameSyncPort {
        next_gen: AtomicU64,
        mark_synced_calls: AtomicU32,
        generations: parking_lot::Mutex<BTreeMap<(String, DataPlaneRoom), (u64, bool)>>,
    }

    impl MultiFrameSyncPort {
        fn new() -> Self {
            Self {
                next_gen: AtomicU64::new(1),
                mark_synced_calls: AtomicU32::new(0),
                generations: parking_lot::Mutex::new(BTreeMap::new()),
            }
        }
    }

    impl DataPlaneSyncPort for MultiFrameSyncPort {
        fn export_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                payload: None,
                server_version: None,
            })
        }

        fn import_room_delta(
            &self,
            _workspace_id: &WorkspaceId,
            _room: &DataPlaneRoom,
            _payload: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn flock_scan_prefix(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            prefix: &[&str],
        ) -> PortResult<Vec<(Vec<String>, Value)>> {
            if workspace_id.0 == "ws_sched_utd"
                && matches!(room, DataPlaneRoom::FlockDoc { flock_doc_id } if flock_doc_id == "ws_sched_utd:sr")
                && prefix == ["schedule"]
            {
                return Ok(vec![(
                    vec!["schedule".to_string(), "sched-1".to_string()],
                    json!({
                        "scheduleId": "sched-1",
                        "machineId": "m-sched-utd"
                    }),
                )]);
            }
            Ok(Vec::new())
        }

        fn clear_remote_workspace_bootstrap(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
            self.generations
                .lock()
                .retain(|(ws, _), _| ws != &workspace_id.0);
            Ok(())
        }

        fn begin_remote_room_sync_generation(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
        ) -> PortResult<u64> {
            let gen_token = self.next_gen.fetch_add(1, Ordering::SeqCst);
            self.generations
                .lock()
                .insert((workspace_id.0.clone(), room.clone()), (gen_token, false));
            Ok(gen_token)
        }

        fn mark_remote_room_connection_synced(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            generation: u64,
        ) -> PortResult<bool> {
            self.mark_synced_calls.fetch_add(1, Ordering::SeqCst);
            if generation == 0 {
                return Ok(false);
            }
            let mut guard = self.generations.lock();
            if let Some(entry) = guard.get_mut(&(workspace_id.0.clone(), room.clone()))
                && entry.0 == generation
            {
                entry.1 = true;
                return Ok(true);
            }
            Ok(false)
        }

        fn remote_room_connection_sync_status(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
        ) -> PortResult<RemoteRoomConnectionSyncStatus> {
            match self
                .generations
                .lock()
                .get(&(workspace_id.0.clone(), room.clone()))
                .copied()
            {
                None => Ok(RemoteRoomConnectionSyncStatus::Unmanaged),
                Some((generation, false)) => {
                    Ok(RemoteRoomConnectionSyncStatus::Syncing { generation })
                }
                Some((generation, true)) => {
                    Ok(RemoteRoomConnectionSyncStatus::Synced { generation })
                }
            }
        }
    }

    async fn write_http_chunk(sock: &mut tokio::net::TcpStream, payload: &str) {
        let header = format!("{:x}\r\n", payload.len());
        drop(sock.write_all(header.as_bytes()).await);
        drop(sock.write_all(payload.as_bytes()).await);
        drop(sock.write_all(b"\r\n").await);
        drop(sock.flush().await);
    }

    async fn convex_query(Json(_body): Json<ConvexCallBody>) -> Json<Value> {
        Json(json!({
            "status": "success",
            "value": {
                "valid": true,
                "userId": "user_sched_utd",
                "workspaces": [{
                    "id": "ws_sched_utd",
                    "name": "Sched UTD WS",
                    "slug": "sched-utd",
                    "role": "owner",
                    "contentMode": "plaintext"
                }]
            }
        }))
    }

    async fn convex_mint(State(gw_origin): State<Arc<String>>) -> Json<Value> {
        Json(json!({
            "token": "tok_sched_utd",
            "gatewayBaseUrl": format!("{}/gw", gw_origin.as_str()),
            "expiresIn": 3600
        }))
    }

    let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_origin = format!("http://{api_addr}");

    let gw_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = gw_listener.local_addr().unwrap();
    let gw_origin = Arc::new(format!("http://{gw_addr}"));

    let (allow_up_to_date_tx, allow_up_to_date_rx) = tokio::sync::watch::channel(false);
    let (close_sse_tx, close_sse_rx) = tokio::sync::watch::channel(false);

    let item = serde_json::to_vec(&json!({ "entries": [] })).unwrap();
    let mut framed = Vec::new();
    framed.extend_from_slice(&(item.len() as u32).to_be_bytes());
    framed.extend_from_slice(&item);
    let data_b64 = Arc::new(STANDARD.encode(&framed));

    let gw_server = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = gw_listener.accept().await else {
                break;
            };
            let mut allow_rx = allow_up_to_date_rx.clone();
            let mut close_rx = close_sse_rx.clone();
            let data_b64 = Arc::clone(&data_b64);
            tokio::spawn(async move {
                let mut reader = BufReader::new(stream);
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                    return;
                }
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let target = parts.next().unwrap_or("").to_string();
                let mut content_len = 0usize;
                let mut line = String::new();
                loop {
                    line.clear();
                    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                        break;
                    }
                    if line == "\r\n" || line == "\n" {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':')
                        && k.trim().eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse::<usize>().unwrap_or(0);
                    }
                }
                if content_len > 0 {
                    let mut drain = vec![0u8; content_len];
                    drop(reader.read_exact(&mut drain).await);
                }
                let mut sock = reader.into_inner();
                if method == "PUT" || method == "POST" {
                    drop(
                        sock.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await,
                    );
                    drop(sock.flush().await);
                    return;
                }
                if target.contains("/bootstrap") {
                    drop(
                        sock.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nStream-Next-Offset: 00000000000000000001\r\nConnection: close\r\n\r\n",
                        )
                        .await,
                    );
                    drop(sock.flush().await);
                    return;
                }
                if target.contains("live=sse") {
                    drop(
                        sock.write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
                        )
                        .await,
                    );
                    drop(sock.flush().await);

                    let is_target_room = target.contains("%3Asr")
                        || target.contains(":sr")
                        || target.contains("schedule%3Asched-1")
                        || target.contains("schedule:sched-1");
                    if !is_target_room {
                        write_http_chunk(&mut sock, ":ok\n\n").await;
                        drop(close_rx.wait_for(|v| *v).await);
                        drop(sock.write_all(b"0\r\n\r\n").await);
                        return;
                    }

                    // Frame 1 omits `upToDate`, followed by an `event: data` batch so the test
                    // receives `room_changed_notifier` deterministically after control processing.
                    let frame_1 = format!(
                        "event: control\ndata: {{\"streamNextOffset\":\"00000000000000000002\"}}\n\nevent: data\ndata: {data_b64}\n\n"
                    );
                    write_http_chunk(&mut sock, &frame_1).await;

                    let allowed = allow_rx.wait_for(|v| *v).await.is_ok();
                    if allowed {
                        // Frame 2 on the same SSE stream sends explicit `upToDate: true`.
                        let frame_2 = "event: control\ndata: {\"streamNextOffset\":\"00000000000000000003\",\"upToDate\":true}\n\n";
                        write_http_chunk(&mut sock, frame_2).await;
                    }
                    drop(close_rx.wait_for(|v| *v).await);
                    drop(sock.write_all(b"0\r\n\r\n").await);
                }
            });
        }
    });

    let app = Router::new()
        .route("/api/query", post(convex_query))
        .route("/api/mutation", post(harness_mutation))
        .route("/api/time", get(harness_time))
        .route("/api/loro-streams/token", post(convex_mint))
        .with_state(Arc::clone(&gw_origin));
    let api_server = tokio::spawn(async move {
        drop(axum::serve(api_listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_sched_utd", "user": { "id": "user_sched_utd" } }).to_string(),
    )
    .unwrap();
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(api_origin.clone()),
        auth_site_url: Some(api_origin.clone()),
        server_url: Some(api_origin.clone()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let bridge = CloudSyncBridge::from_env_and_data_dir(env, temp.path()).expect("bridge");
    let sync_port = Arc::new(MultiFrameSyncPort::new());
    let (event_tx, mut event_rx) =
        tokio::sync::mpsc::unbounded_channel::<(DataPlaneRoom, RemoteRoomConnectionSyncStatus)>();
    let sync_for_cb = Arc::clone(&sync_port);

    let handle = bridge
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: temp.path().to_path_buf(),
            machine_id: "m-sched-utd".to_string(),
            default_machine_name: "SchedMac".to_string(),
            os: "macos".to_string(),
            cli_version: "0.1.0".to_string(),
            bootstrap: RemoteCatalogBootstrap {
                user_id: "user_sched_utd".to_string(),
                machine_name: Some("SchedMac".to_string()),
                workspaces: vec![RemoteCatalogWorkspace {
                    workspace_id: "ws_sched_utd".to_string(),
                    name: "Sched UTD WS".to_string(),
                    slug: "sched-utd".to_string(),
                    role: "owner".to_string(),
                }],
            },
            sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            local_push_sink: Arc::new(NoopPushSink),
            room_changed_notifier: Arc::new(move |ws, room| {
                let status = sync_for_cb
                    .remote_room_connection_sync_status(ws, room)
                    .unwrap_or(RemoteRoomConnectionSyncStatus::Unmanaged);
                drop(event_tx.send((room.clone(), status)));
            }),
            machine_monitor_sampler: None,
            clock: Arc::new(VirtualClock::new(1_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .expect("start bridge");

    let ws = WorkspaceId("ws_sched_utd".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: "ws_sched_utd:sr".to_string(),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched-1".to_string(),
    };

    // Wait for both rooms to finish processing Frame 1 (control without `upToDate` + `data`).
    let mut sr_gen_before = None;
    let mut doc_gen_before = None;
    while sr_gen_before.is_none() || doc_gen_before.is_none() {
        let (room, status) = tokio::time::timeout(Duration::from_secs(10), event_rx.recv())
            .await
            .expect("frame 1 event timeout")
            .expect("event channel open");
        if room == sr_room {
            match status {
                RemoteRoomConnectionSyncStatus::Syncing { generation } => {
                    sr_gen_before = Some(generation);
                }
                other => panic!(":sr must stay Syncing without upToDate, got {other:?}"),
            }
        }
        if room == doc_room {
            match status {
                RemoteRoomConnectionSyncStatus::Syncing { generation } => {
                    doc_gen_before = Some(generation);
                }
                other => panic!("schedule doc must stay Syncing without upToDate, got {other:?}"),
            }
        }
    }
    let sr_gen_before = sr_gen_before.unwrap();
    let doc_gen_before = doc_gen_before.unwrap();
    assert_eq!(sync_port.mark_synced_calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        sync_port.remote_room_connection_sync_status(&ws, &sr_room),
        Ok(RemoteRoomConnectionSyncStatus::Syncing {
            generation: sr_gen_before
        })
    );
    assert_eq!(
        sync_port.remote_room_connection_sync_status(&ws, &doc_room),
        Ok(RemoteRoomConnectionSyncStatus::Syncing {
            generation: doc_gen_before
        })
    );

    // Emit Frame 2 with `upToDate: true` on the same SSE connections -> same generations become Synced.
    assert!(allow_up_to_date_tx.send(true).is_ok());
    let mut sr_synced = false;
    let mut doc_synced = false;
    while !sr_synced || !doc_synced {
        let (room, status) = tokio::time::timeout(Duration::from_secs(10), event_rx.recv())
            .await
            .expect("frame 2 synced event timeout")
            .expect("event channel open");
        if room == sr_room
            && let RemoteRoomConnectionSyncStatus::Synced { generation } = status
        {
            assert_eq!(generation, sr_gen_before);
            sr_synced = true;
        }
        if room == doc_room
            && let RemoteRoomConnectionSyncStatus::Synced { generation } = status
        {
            assert_eq!(generation, doc_gen_before);
            doc_synced = true;
        }
    }

    let _closed = close_sse_tx.send(true).is_ok();
    handle.shutdown();
    api_server.abort();
    gw_server.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn cloud_bridge_bootstraps_zstd_snapshots_syncs_idle_sessions_recovers_410_and_flushes_offline_rooms()
 {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::LoroMetaSessionInfo;
    use parking_lot::Mutex;
    use std::collections::BTreeMap;
    use tokio::sync::watch;

    struct InteropState {
        origin: String,
        meta_boot_calls: AtomicU32,
        idle_doc_boot_calls: AtomicU32,
        session_sse_connected: watch::Sender<u32>,
        rust_new_sse_connected: watch::Sender<u32>,
        meta_410_sent: AtomicBool,
        meta_sse_offsets: Mutex<Vec<String>>,
        sse_offset_20_tx: watch::Sender<bool>,
        rust_session_posts: AtomicU32,
        rust_session_post_tx: watch::Sender<u32>,
        offline_doc_posts: AtomicU32,
        offline_doc_post_tx: watch::Sender<u32>,
        mf_posts: AtomicU32,
        mf_post_tx: watch::Sender<u32>,
        zstd_flk2_initial: Vec<u8>,
        zstd_flk2_after_410: Vec<u8>,
        zstd_idle_doc_snap: Vec<u8>,
        live_ts_reply_doc: Vec<u8>,
    }

    struct InteropSyncPort {
        imported_flock_bins: Mutex<Vec<Vec<u8>>>,
        imported_docs: Mutex<BTreeMap<String, Vec<String>>>,
        imported_tx: watch::Sender<u32>,
        post_410_tx: watch::Sender<bool>,
        live_reply_tx: watch::Sender<bool>,
        list_idle: AtomicBool,
    }

    impl DataPlaneSyncPort for InteropSyncPort {
        fn import_room_delta(
            &self,
            _ws: &WorkspaceId,
            room: &DataPlaneRoom,
            delta: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            match (room, delta) {
                (DataPlaneRoom::Meta, DataPlaneDelta::FlockBinary { data_base64 }) => {
                    let bytes = STANDARD.decode(&data_base64).unwrap();
                    if bytes == b"FLK2-after-410" {
                        let _delivered = self.post_410_tx.send(true).is_ok();
                    } else if bytes == b"FLK2-initial" {
                        self.list_idle.store(true, Ordering::SeqCst);
                    }
                    self.imported_flock_bins.lock().push(bytes);
                    let next = self.imported_tx.borrow().saturating_add(1);
                    let _delivered = self.imported_tx.send(next).is_ok();
                }
                (DataPlaneRoom::Doc { doc_id }, DataPlaneDelta::DocUpdate { data_base64 }) => {
                    let raw = STANDARD.decode(&data_base64).unwrap();
                    let doc = loro::LoroDoc::new();
                    doc.import(&raw).unwrap();
                    let txt = doc.get_text("msg").to_string();
                    let is_rust_live_reply = doc_id == "session-rust-new" && txt == "ts-live-reply";
                    self.imported_docs
                        .lock()
                        .entry(doc_id.clone())
                        .or_default()
                        .push(txt);
                    if is_rust_live_reply {
                        let _delivered = self.live_reply_tx.send(true).is_ok();
                    }
                    let next = self.imported_tx.borrow().saturating_add(1);
                    let _delivered = self.imported_tx.send(next).is_ok();
                }
                _ => {}
            }
            Ok(Some("v_ok".to_string()))
        }

        fn merge_imported_delta_versions(
            &self,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
            _payloads: &[DataPlaneDelta],
        ) -> PortResult<Option<String>> {
            Ok(Some("v_merged".to_string()))
        }

        fn export_room_delta(
            &self,
            _ws: &WorkspaceId,
            room: &DataPlaneRoom,
            have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            match room {
                DataPlaneRoom::FlockDoc { flock_doc_id } if flock_doc_id.contains(":mf:") => {
                    if have_version.is_none() {
                        Ok(DataPlaneSyncResult {
                            server_version: Some("mf_v1".to_string()),
                            payload: Some(DataPlaneDelta::FlockJson {
                                bundle: json!({ "version": 0, "entries": {} }),
                            }),
                        })
                    } else {
                        Ok(DataPlaneSyncResult {
                            server_version: Some("mf_v1".to_string()),
                            payload: None,
                        })
                    }
                }
                DataPlaneRoom::Doc { doc_id }
                    if doc_id == "session-rust-new" || doc_id == "session-offline-local" =>
                {
                    if have_version.is_none() {
                        let d = loro::LoroDoc::new();
                        d.get_text("msg").insert(0, doc_id).unwrap();
                        let bytes = d.export(loro::ExportMode::Snapshot).unwrap();
                        Ok(DataPlaneSyncResult {
                            server_version: Some("doc_v1".to_string()),
                            payload: Some(DataPlaneDelta::DocUpdate {
                                data_base64: STANDARD.encode(bytes),
                            }),
                        })
                    } else {
                        Ok(DataPlaneSyncResult {
                            server_version: Some("doc_v1".to_string()),
                            payload: None,
                        })
                    }
                }
                _ => Ok(DataPlaneSyncResult {
                    server_version: Some("v1".to_string()),
                    payload: None,
                }),
            }
        }

        fn register_local_machine(
            &self,
            _ws: &WorkspaceId,
            _reg: &lody_ports::LocalMachineRegistration,
        ) -> PortResult<()> {
            Ok(())
        }

        fn read_session_meta_fields_map(
            &self,
            ws: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            if ws.0 == "ws_interop" && session_id == "rust-new" {
                let mut m = serde_json::Map::new();
                m.insert("id".to_string(), json!("rust-new"));
                m.insert("machineId".to_string(), json!("m_i_1"));
                return Ok(Some(m));
            }
            Ok(None)
        }

        fn list_workspace_session_meta_fields(
            &self,
            ws: &WorkspaceId,
        ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
            if ws.0 == "ws_interop" && self.list_idle.load(Ordering::SeqCst) {
                let mut m = serde_json::Map::new();
                m.insert("id".to_string(), json!("s-idle-ts"));
                m.insert("machineId".to_string(), json!("peer-ts-machine"));
                m.insert("isArchived".to_string(), json!(false));
                return Ok(vec![("s-idle-ts".to_string(), m)]);
            }
            Ok(Vec::new())
        }

        fn list_machine_sessions_needing_dispatch(
            &self,
            _ws: &WorkspaceId,
            _mid: &str,
        ) -> PortResult<Vec<LoroMetaSessionInfo>> {
            Ok(Vec::new())
        }
    }

    struct RecordingSink(tokio::sync::mpsc::UnboundedSender<(String, DataPlaneRoom)>);
    impl DataPlanePushSink for RecordingSink {
        fn notify_room_updated(&self, ws: &str, room: DataPlaneRoom) {
            drop(self.0.send((ws.to_string(), room)));
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    fn multipart_snapshot(
        snap_offset: &str,
        next_offset: &str,
        body_bytes: &[u8],
    ) -> (HeaderMap, Vec<u8>) {
        let boundary = "b_test_snap";
        let mut body = Vec::new();
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(body_bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_str(&format!("multipart/mixed; boundary={boundary}"))
                .unwrap(),
        );
        h.insert(
            "stream-snapshot-offset",
            axum::http::HeaderValue::from_str(snap_offset).unwrap(),
        );
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_str(next_offset).unwrap(),
        );
        (h, body)
    }

    async fn i_query(Json(body): Json<ConvexCallBody>) -> Json<Value> {
        let val = match body.path.as_str() {
            "deviceAuth:listMyWorkspacesForCliToken" => json!({
                "valid": true,
                "userId": "user_i_1",
                "workspaces": [
                    { "id": "ws_interop", "name": "Interop WS", "slug": "interop", "role": "owner", "contentMode": "plaintext" }
                ]
            }),
            _ => json!(null),
        };
        Json(json!({ "status": "success", "value": val }))
    }

    async fn i_mutation() -> Json<Value> {
        Json(json!({
            "status": "success",
            "value": { "success": true, "existing": true, "sharedWithTeam": false }
        }))
    }

    async fn i_time() -> Json<Value> {
        Json(json!({ "serverTimeMs": 1_760_000_000_000u64 }))
    }

    async fn i_mint(State(st): State<Arc<InteropState>>) -> Response {
        Json(json!({
            "token": "tok_interop",
            "gatewayBaseUrl": format!("{}/gw", st.origin),
            "expiresIn": 3600
        }))
        .into_response()
    }

    async fn i_stream_get(
        State(st): State<Arc<InteropState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<HarnessStreamQuery>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        if q.ephemeral.is_some() {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":ok\n\n".to_vec()));
        }
        if stream_id.ends_with(":meta") {
            if q.live.as_deref() == Some("sse") {
                let off = q.offset.unwrap_or_default();
                st.meta_sse_offsets.lock().push(off.clone());
                if off == "00000000000000000020" {
                    let _delivered = st.sse_offset_20_tx.send(true).is_ok();
                }
                if !st.meta_410_sent.swap(true, Ordering::SeqCst) {
                    return Err(StatusCode::GONE);
                }
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                return Ok((h, b":ok\n\n".to_vec()));
            }
            let call = st.meta_boot_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call == 1 {
                return Ok(multipart_snapshot(
                    "00000000000000000005",
                    "00000000000000000005",
                    &st.zstd_flk2_initial,
                ));
            }
            return Ok(multipart_snapshot(
                "00000000000000000020",
                "00000000000000000020",
                &st.zstd_flk2_after_410,
            ));
        }
        if stream_id.ends_with(":s:s-idle-ts") {
            if q.live.as_deref() == Some("sse") {
                let next = st.session_sse_connected.borrow().saturating_add(1);
                let _delivered = st.session_sse_connected.send(next).is_ok();
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                return Ok((h, b":ok\n\n".to_vec()));
            }
            let call = st.idle_doc_boot_calls.fetch_add(1, Ordering::SeqCst) + 1;
            let body_doc = if call == 1 {
                &st.zstd_idle_doc_snap
            } else {
                &st.live_ts_reply_doc
            };
            return Ok(multipart_snapshot(
                "00000000000000000003",
                "00000000000000000003",
                body_doc,
            ));
        }
        if stream_id.ends_with(":s:rust-new") {
            if q.live.as_deref() == Some("sse") {
                let next = st.rust_new_sse_connected.borrow().saturating_add(1);
                let _delivered = st.rust_new_sse_connected.send(next).is_ok();
                let mut framed = Vec::new();
                let item = &st.live_ts_reply_doc;
                framed.extend_from_slice(&(item.len() as u32).to_be_bytes());
                framed.extend_from_slice(item);
                let b64 = STANDARD.encode(&framed);
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                return Ok((
                    h,
                    format!(
                        "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000008\"}}\n\n"
                    )
                    .into_bytes(),
                ));
            }
            let mut h = HeaderMap::new();
            h.insert(
                "stream-next-offset",
                axum::http::HeaderValue::from_static("00000000000000000004"),
            );
            return Ok((h, Vec::new()));
        }
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        Ok((h, Vec::new()))
    }

    async fn i_stream_post_or_put(
        State(st): State<Arc<InteropState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
    ) -> StatusCode {
        if stream_id.contains(":mf:") {
            let n = st.mf_posts.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.mf_post_tx.send(n).is_ok();
        } else if stream_id.ends_with(":s:rust-new") {
            let n = st.rust_session_posts.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.rust_session_post_tx.send(n).is_ok();
        } else if stream_id.ends_with(":s:offline-local") {
            let n = st.offline_doc_posts.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.offline_doc_post_tx.send(n).is_ok();
        }
        StatusCode::OK
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());

    let idle_doc = loro::LoroDoc::new();
    idle_doc.get_text("msg").insert(0, "hello from ts").unwrap();
    let idle_snap = idle_doc.export(loro::ExportMode::Snapshot).unwrap();
    let zstd_idle_doc_snap = zstd::bulk::compress(&idle_snap, 3).unwrap();

    let ts_reply = loro::LoroDoc::new();
    ts_reply.get_text("msg").insert(0, "ts-live-reply").unwrap();
    let live_ts_reply_doc = ts_reply.export(loro::ExportMode::Snapshot).unwrap();

    let zstd_flk2_initial = zstd::bulk::compress(b"FLK2-initial", 3).unwrap();
    let zstd_flk2_after_410 = zstd::bulk::compress(b"FLK2-after-410", 3).unwrap();

    let (session_sse_tx, mut session_sse_rx) = watch::channel(0u32);
    let (rust_new_sse_tx, mut rust_new_sse_rx) = watch::channel(0u32);
    let (rust_post_tx, mut rust_post_rx) = watch::channel(0u32);
    let (offline_post_tx, mut offline_post_rx) = watch::channel(0u32);
    let (mf_post_tx, mut mf_post_rx) = watch::channel(0u32);
    let (imported_tx, mut imported_rx) = watch::channel(0u32);
    let (post_410_tx, mut post_410_rx) = watch::channel(false);
    let (sse_offset_20_tx, mut sse_offset_20_rx) = watch::channel(false);
    let (live_reply_tx, mut live_reply_rx) = watch::channel(false);

    let state = Arc::new(InteropState {
        origin: origin.clone(),
        meta_boot_calls: AtomicU32::new(0),
        idle_doc_boot_calls: AtomicU32::new(0),
        session_sse_connected: session_sse_tx,
        rust_new_sse_connected: rust_new_sse_tx,
        meta_410_sent: AtomicBool::new(false),
        meta_sse_offsets: Mutex::new(Vec::new()),
        sse_offset_20_tx,
        rust_session_posts: AtomicU32::new(0),
        rust_session_post_tx: rust_post_tx,
        offline_doc_posts: AtomicU32::new(0),
        offline_doc_post_tx: offline_post_tx,
        mf_posts: AtomicU32::new(0),
        mf_post_tx,
        zstd_flk2_initial,
        zstd_flk2_after_410,
        zstd_idle_doc_snap,
        live_ts_reply_doc,
    });

    let app = Router::new()
        .route("/api/query", post(i_query))
        .route("/api/mutation", post(i_mutation))
        .route("/api/time", get(i_time))
        .route("/api/loro-streams/token", post(i_mint))
        .route("/gw/ds/lody/{stream_id}/bootstrap", get(i_stream_get))
        .route(
            "/gw/ds/lody/{stream_id}",
            get(i_stream_get)
                .post(i_stream_post_or_put)
                .put(i_stream_post_or_put),
        )
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_i", "user": { "id": "user_i_1" } }).to_string(),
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
    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let p = temp.path().to_path_buf();
        move || b.bootstrap_catalog(&p, "m_i_1").unwrap().unwrap()
    })
    .await
    .unwrap();

    let sync_port = Arc::new(InteropSyncPort {
        imported_flock_bins: Mutex::new(Vec::new()),
        imported_docs: Mutex::new(BTreeMap::new()),
        imported_tx,
        post_410_tx,
        live_reply_tx,
        list_idle: AtomicBool::new(false),
    });
    let (push_tx, _push_rx) = tokio::sync::mpsc::unbounded_channel();
    let virtual_clock = Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000));
    let clock: Arc<dyn ClockPort> = Arc::clone(&virtual_clock) as Arc<dyn ClockPort>;
    let handle = bridge
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: temp.path().to_path_buf(),
            machine_id: "m_i_1".to_string(),
            default_machine_name: "m_i_1".to_string(),
            cli_version: "1.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap,
            sync_port: sync_port.clone(),
            local_push_sink: Arc::new(RecordingSink(push_tx)),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .unwrap();

    // Queue an offline session doc update BEFORE bootstrap finishes (yield_now hasn't run bootstrap).
    handle.notify_room_updated(
        "ws_interop",
        DataPlaneRoom::Doc {
            doc_id: "session-offline-local".to_string(),
        },
    );

    // 1. Zstd FLK2 bootstrap + 410 re-bootstrap + offline flush MUST NOT bulk-subscribe
    //    historical peer sessions (`s-idle-ts`) from `:meta` alone:
    wait_watch_at_least(&mut imported_rx, 1, 30).await;
    wait_watch_at_least(&mut mf_post_rx, 1, 30).await;
    wait_watch_at_least(&mut offline_post_rx, 1, 30).await;

    post_410_rx.wait_for(|v| *v).await.unwrap();
    sse_offset_20_rx.wait_for(|v| *v).await.unwrap();
    let offsets = state.meta_sse_offsets.lock().clone();
    assert!(
        offsets.contains(&"00000000000000000005".to_string())
            && offsets.contains(&"00000000000000000020".to_string()),
        "410 Gone must re-bootstrap :meta and advance SSE offset: {offsets:?}"
    );
    assert_eq!(
        state.idle_doc_boot_calls.load(Ordering::SeqCst),
        0,
        "historical peer session s-idle-ts must not be subscribed on :meta scan alone"
    );

    // 2. Observer join (UDS retain) subscribes on demand, receives zstd snapshot, and releases cleanly;
    //    subsequent on-demand `sync_room_for_read_blocking` re-pulls remote updates:
    let idle_room = DataPlaneRoom::Doc {
        doc_id: "session-s-idle-ts".to_string(),
    };
    handle.retain_room_observer("ws_interop", idle_room.clone());
    wait_watch_at_least(&mut session_sse_rx, 1, 30).await;
    assert_eq!(
        sync_port
            .imported_docs
            .lock()
            .get("session-s-idle-ts")
            .cloned(),
        Some(vec!["hello from ts".to_string()]),
        "retained observer must bootstrap & decompress zstd snapshot"
    );
    handle.release_room_observer("ws_interop", idle_room.clone());
    tokio::task::yield_now().await;

    let handle_for_read = Arc::clone(&handle);
    tokio::task::spawn_blocking(move || {
        handle_for_read.sync_room_for_read_blocking("ws_interop", idle_room, 2_000, 10_000)
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        sync_port
            .imported_docs
            .lock()
            .get("session-s-idle-ts")
            .cloned(),
        Some(vec![
            "hello from ts".to_string(),
            "ts-live-reply".to_string()
        ]),
        "on-demand read after release must re-pull newer TS remote updates"
    );
    virtual_clock.advance_ms(10_050);
    advance_virtual(Duration::from_millis(10_050)).await;

    // 3. Rust pushes new session -> transient SSE attaches and receives TS live reply, then cleans up:
    handle.notify_room_updated(
        "ws_interop",
        DataPlaneRoom::Doc {
            doc_id: "session-rust-new".to_string(),
        },
    );
    wait_watch_at_least(&mut rust_post_rx, 1, 30).await;
    wait_watch_at_least(&mut rust_new_sse_rx, 1, 30).await;
    live_reply_rx.wait_for(|v| *v).await.unwrap();
    assert_eq!(
        sync_port
            .imported_docs
            .lock()
            .get("session-rust-new")
            .cloned(),
        Some(vec!["ts-live-reply".to_string()])
    );
    virtual_clock.advance_ms(120_050);
    advance_virtual(Duration::from_millis(120_050)).await;

    handle.shutdown();
    server.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn cloud_bridge_limits_permanent_sse_to_pending_local_and_releases_transient_remote_reads() {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::LoroMetaSessionInfo;
    use parking_lot::Mutex;
    use std::collections::BTreeMap;
    use tokio::sync::watch;

    struct ScopeState {
        origin: String,
        session_boot_counts: Mutex<BTreeMap<String, u32>>,
        session_sse_counts: Mutex<BTreeMap<String, u32>>,
        remote_post_tx: watch::Sender<u32>,
        remote_posts: AtomicU32,
        pending_sse_tx: watch::Sender<u32>,
        meta_sse_sent_update: AtomicBool,
        remote_snap: Vec<u8>,
    }

    struct ScopeSyncPort {
        meta_imports_tx: watch::Sender<u32>,
        meta_imports: AtomicU32,
        remote_imported_tx: watch::Sender<u32>,
        remote_imported: AtomicU32,
    }

    impl DataPlaneSyncPort for ScopeSyncPort {
        fn import_room_delta(
            &self,
            _ws: &WorkspaceId,
            room: &DataPlaneRoom,
            _delta: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            if matches!(room, DataPlaneRoom::Meta) {
                let n = self.meta_imports.fetch_add(1, Ordering::SeqCst) + 1;
                let _delivered = self.meta_imports_tx.send(n).is_ok();
            } else if matches!(room, DataPlaneRoom::Doc { doc_id } if doc_id == "session-s-remote-1")
            {
                let n = self.remote_imported.fetch_add(1, Ordering::SeqCst) + 1;
                let _delivered = self.remote_imported_tx.send(n).is_ok();
            }
            Ok(Some("v1".to_string()))
        }

        fn export_room_delta(
            &self,
            _ws: &WorkspaceId,
            room: &DataPlaneRoom,
            have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            if matches!(room, DataPlaneRoom::Doc { doc_id } if doc_id == "session-s-remote-1")
                && have_version.is_none()
            {
                return Ok(DataPlaneSyncResult {
                    server_version: Some("rv1".to_string()),
                    payload: Some(DataPlaneDelta::DocUpdate {
                        data_base64: STANDARD.encode(b"remote-write"),
                    }),
                });
            }
            Ok(DataPlaneSyncResult {
                server_version: Some("v1".to_string()),
                payload: None,
            })
        }

        fn register_local_machine(
            &self,
            _ws: &WorkspaceId,
            _reg: &lody_ports::LocalMachineRegistration,
        ) -> PortResult<()> {
            Ok(())
        }

        fn read_session_meta_fields_map(
            &self,
            _ws: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            let mut map = serde_json::Map::new();
            map.insert("id".to_string(), json!(session_id));
            let machine = if session_id.starts_with("s-local-") {
                "m_scope"
            } else {
                "m_other"
            };
            map.insert("machineId".to_string(), json!(machine));
            Ok(Some(map))
        }

        fn list_workspace_session_meta_fields(
            &self,
            _ws: &WorkspaceId,
        ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
            let ids = [
                ("s-local-pending", "m_scope"),
                ("s-local-idle-1", "m_scope"),
                ("s-local-idle-2", "m_scope"),
                ("s-remote-1", "m_other"),
                ("s-remote-2", "m_other"),
                ("s-remote-3", "m_other"),
            ];
            Ok(ids
                .into_iter()
                .map(|(sid, mid)| {
                    let mut m = serde_json::Map::new();
                    m.insert("id".to_string(), json!(sid));
                    m.insert("machineId".to_string(), json!(mid));
                    m.insert("isArchived".to_string(), json!(false));
                    (sid.to_string(), m)
                })
                .collect())
        }

        fn list_machine_sessions_needing_dispatch(
            &self,
            ws: &WorkspaceId,
            machine_id: &str,
        ) -> PortResult<Vec<LoroMetaSessionInfo>> {
            if ws.0 != "ws_scope" {
                return Ok(Vec::new());
            }
            let make_info = |sid: &str, pending: bool| LoroMetaSessionInfo {
                session_id: sid.to_string(),
                machine_id: machine_id.to_string(),
                owner_user_id: Some("u_scope".to_string()),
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
                gitlab_base_url: None,
                gitlab_repo_path: None,
                acp_session_id: None,
                history_backend: None,
                message_queue_updated_at: None,
                latest_user_msg_id: pending.then(|| "m1".to_string()),
                last_handled_user_msg_id: None,
                processing_user_msg_id: None,
                last_canceled_turn: None,
                is_archived: false,
                is_deleted: false,
            };
            Ok(vec![
                make_info("s-local-pending", true),
                make_info("s-local-idle-1", false),
                make_info("s-local-idle-2", false),
            ])
        }
    }

    async fn s_query(Json(body): Json<ConvexCallBody>) -> Json<Value> {
        let val = match body.path.as_str() {
            "deviceAuth:listMyWorkspacesForCliToken" => json!({
                "valid": true,
                "userId": "u_scope",
                "workspaces": [
                    { "id": "ws_scope", "name": "Scope WS", "slug": "scope", "role": "owner", "contentMode": "plaintext" }
                ]
            }),
            _ => json!(null),
        };
        Json(json!({ "status": "success", "value": val }))
    }

    async fn s_mutation() -> Json<Value> {
        Json(json!({
            "status": "success",
            "value": { "success": true, "existing": true, "sharedWithTeam": false }
        }))
    }

    async fn s_time() -> Json<Value> {
        Json(json!({ "serverTimeMs": 1_760_000_000_000u64 }))
    }

    async fn s_mint(State(st): State<Arc<ScopeState>>) -> Response {
        Json(json!({
            "token": "tok_scope",
            "gatewayBaseUrl": format!("{}/gw", st.origin),
            "expiresIn": 3600
        }))
        .into_response()
    }

    async fn s_stream_get(
        State(st): State<Arc<ScopeState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<HarnessStreamQuery>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        if q.ephemeral.is_some() {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":ok\n\n".to_vec()));
        }
        if let Some((_, sid)) = stream_id.split_once(":s:") {
            if q.live.as_deref() == Some("sse") {
                *st.session_sse_counts
                    .lock()
                    .entry(sid.to_string())
                    .or_insert(0) += 1;
                if sid == "s-local-pending" {
                    let next = st.pending_sse_tx.borrow().saturating_add(1);
                    let _delivered = st.pending_sse_tx.send(next).is_ok();
                }
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                return Ok((h, b":ok\n\n".to_vec()));
            }
            *st.session_boot_counts
                .lock()
                .entry(sid.to_string())
                .or_insert(0) += 1;
            let mut h = HeaderMap::new();
            h.insert(
                "stream-next-offset",
                axum::http::HeaderValue::from_static("00000000000000000002"),
            );
            let body = if sid == "s-remote-1" {
                st.remote_snap.clone()
            } else {
                Vec::new()
            };
            return Ok((h, body));
        }
        if stream_id.ends_with(":meta") && q.live.as_deref() == Some("sse") {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            if !st.meta_sse_sent_update.swap(true, Ordering::SeqCst) {
                let item = serde_json::to_vec(&json!({ "entries": {} })).unwrap();
                let mut framed = Vec::new();
                framed.extend_from_slice(&(item.len() as u32).to_be_bytes());
                framed.extend_from_slice(&item);
                let b64 = STANDARD.encode(&framed);
                return Ok((
                    h,
                    format!(
                        "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000009\"}}\n\n"
                    )
                    .into_bytes(),
                ));
            }
            return Ok((h, b":ok\n\n".to_vec()));
        }
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        Ok((h, Vec::new()))
    }

    async fn s_stream_post_or_put(
        State(st): State<Arc<ScopeState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
    ) -> StatusCode {
        if stream_id.ends_with(":s:s-remote-1") {
            let n = st.remote_posts.fetch_add(1, Ordering::SeqCst) + 1;
            let _delivered = st.remote_post_tx.send(n).is_ok();
        }
        StatusCode::OK
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());

    let remote_doc = loro::LoroDoc::new();
    remote_doc.get_text("msg").insert(0, "remote-only").unwrap();
    let remote_snap = remote_doc.export(loro::ExportMode::Snapshot).unwrap();

    let (remote_post_tx, mut remote_post_rx) = watch::channel(0u32);
    let (pending_sse_tx, mut pending_sse_rx) = watch::channel(0u32);
    let (meta_imports_tx, mut meta_imports_rx) = watch::channel(0u32);
    let (remote_imported_tx, mut remote_imported_rx) = watch::channel(0u32);

    let state = Arc::new(ScopeState {
        origin: origin.clone(),
        session_boot_counts: Mutex::new(BTreeMap::new()),
        session_sse_counts: Mutex::new(BTreeMap::new()),
        remote_post_tx,
        remote_posts: AtomicU32::new(0),
        pending_sse_tx,
        meta_sse_sent_update: AtomicBool::new(false),
        remote_snap,
    });
    let app = Router::new()
        .route("/api/query", post(s_query))
        .route("/api/mutation", post(s_mutation))
        .route("/api/time", get(s_time))
        .route("/api/loro-streams/token", post(s_mint))
        .route("/gw/ds/lody/{stream_id}/bootstrap", get(s_stream_get))
        .route(
            "/gw/ds/lody/{stream_id}",
            get(s_stream_get)
                .post(s_stream_post_or_put)
                .put(s_stream_post_or_put),
        )
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_s", "user": { "id": "u_scope" } }).to_string(),
    )
    .unwrap();
    let bridge = CloudSyncBridge::from_env_and_data_dir(
        CloudEnvConfig {
            is_cloud_platform: true,
            auth_url: Some(origin.clone()),
            auth_site_url: Some(origin.clone()),
            server_url: Some(origin),
            loro_streams_ws_enabled: false,
            https_proxy: None,
            no_proxy: Vec::new(),
        },
        temp.path(),
    )
    .expect("bridge");
    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let p = temp.path().to_path_buf();
        move || b.bootstrap_catalog(&p, "m_scope").unwrap().unwrap()
    })
    .await
    .unwrap();

    let sync_port = Arc::new(ScopeSyncPort {
        meta_imports_tx,
        meta_imports: AtomicU32::new(0),
        remote_imported_tx,
        remote_imported: AtomicU32::new(0),
    });
    let handle = bridge
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: temp.path().to_path_buf(),
            machine_id: "m_scope".to_string(),
            default_machine_name: "m_scope".to_string(),
            cli_version: "1.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap,
            sync_port: sync_port.clone(),
            local_push_sink: Arc::new(NoopPushSink),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock: Arc::new(lody_ports::VirtualClock::new(1_760_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .unwrap();

    // Wait for startup pending local session SSE + one Meta SSE update to run ensure_machine_sessions_synced.
    wait_watch_at_least(&mut pending_sse_rx, 1, 30).await;
    wait_watch_at_least(&mut meta_imports_rx, 1, 30).await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }

    assert_eq!(
        state.session_sse_counts.lock().clone(),
        BTreeMap::from([("s-local-pending".to_string(), 1)]),
        "only pending local-machine session may open SSE"
    );
    let boots_before = state.session_boot_counts.lock().clone();
    for sid in [
        "s-local-idle-1",
        "s-local-idle-2",
        "s-remote-1",
        "s-remote-2",
        "s-remote-3",
    ] {
        assert_eq!(
            boots_before.get(sid).copied().unwrap_or(0),
            0,
            "idle/remote session {sid} must have 0 bootstrap requests"
        );
    }

    // Pushing a remote-machine session doc without a UDS observer must not auto-subscribe SSE.
    handle.notify_room_updated(
        "ws_scope",
        DataPlaneRoom::Doc {
            doc_id: "session-s-remote-1".to_string(),
        },
    );
    wait_watch_at_least(&mut remote_post_rx, 1, 30).await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        state
            .session_sse_counts
            .lock()
            .get("s-remote-1")
            .copied()
            .unwrap_or(0),
        0,
        "remote-machine push must not start SSE without an observer"
    );

    // One-off transient read of remote session performs 1 bootstrap, then releases with 0 SSE/pulls.
    let h_read = Arc::clone(&handle);
    tokio::task::spawn_blocking(move || {
        h_read.sync_room_for_read_blocking(
            "ws_scope",
            DataPlaneRoom::Doc {
                doc_id: "session-s-remote-1".to_string(),
            },
            2_000,
            5_000,
        )
    })
    .await
    .unwrap()
    .unwrap();
    wait_watch_at_least(&mut remote_imported_rx, 1, 30).await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        state
            .session_boot_counts
            .lock()
            .get("s-remote-1")
            .copied()
            .unwrap_or(0),
        1,
        "one-off remote read must bootstrap once"
    );
    assert_eq!(
        state
            .session_sse_counts
            .lock()
            .get("s-remote-1")
            .copied()
            .unwrap_or(0),
        0,
        "one-off remote read must release after first sync without starting SSE"
    );

    handle.shutdown();
    server.abort();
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

    #[derive(Default)]
    struct BridgeEventVisitor {
        message: Option<String>,
        workspace_id: Option<String>,
        parity_json: Option<String>,
    }

    impl lody_telemetry::tracing::field::Visit for BridgeEventVisitor {
        fn record_str(&mut self, field: &lody_telemetry::tracing::field::Field, value: &str) {
            match field.name() {
                "message" => self.message = Some(value.to_string()),
                "workspace_id" => self.workspace_id = Some(value.to_string()),
                "parity_json" => self.parity_json = Some(value.to_string()),
                _ => {}
            }
        }

        fn record_debug(
            &mut self,
            field: &lody_telemetry::tracing::field::Field,
            value: &dyn std::fmt::Debug,
        ) {
            let rendered = format!("{value:?}");
            let unquoted = rendered
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(&rendered)
                .to_string();
            match field.name() {
                "message" if self.message.is_none() => self.message = Some(unquoted),
                "workspace_id" if self.workspace_id.is_none() => self.workspace_id = Some(unquoted),
                "parity_json" if self.parity_json.is_none() => self.parity_json = Some(unquoted),
                _ => {}
            }
        }
    }

    struct BridgeEventSubscriber {
        ws_a_stopped_tx: tokio::sync::watch::Sender<u32>,
        bootstrapped_tx: tokio::sync::watch::Sender<u32>,
        catalog_refused_tx: tokio::sync::watch::Sender<u32>,
    }

    impl lody_telemetry::tracing::Subscriber for BridgeEventSubscriber {
        fn enabled(&self, _metadata: &lody_telemetry::tracing::Metadata<'_>) -> bool {
            true
        }

        fn new_span(
            &self,
            _span: &lody_telemetry::tracing::span::Attributes<'_>,
        ) -> lody_telemetry::tracing::span::Id {
            lody_telemetry::tracing::span::Id::from_u64(1)
        }

        fn record(
            &self,
            _span: &lody_telemetry::tracing::span::Id,
            _values: &lody_telemetry::tracing::span::Record<'_>,
        ) {
        }

        fn record_follows_from(
            &self,
            _span: &lody_telemetry::tracing::span::Id,
            _follows: &lody_telemetry::tracing::span::Id,
        ) {
        }

        fn event(&self, event: &lody_telemetry::tracing::Event<'_>) {
            let mut visitor = BridgeEventVisitor::default();
            event.record(&mut visitor);
            let msg = visitor.message.as_deref().unwrap_or("");
            if msg == "cloud workspace bootstrap stopped due to terminal auth/permission error"
                && visitor.workspace_id.as_deref() == Some("ws_a")
            {
                self.ws_a_stopped_tx
                    .send_modify(|next| *next = next.saturating_add(1));
            }
            if event.metadata().target() == lody_telemetry::PARITY_TRACE_TARGET
                && visitor
                    .parity_json
                    .as_deref()
                    .is_some_and(|raw| raw.contains("cloud_stream_bootstrapped"))
            {
                self.bootstrapped_tx
                    .send_modify(|next| *next = next.saturating_add(1));
            }
            if msg == "cloud catalog refresh refused; stopping catalog discovery" {
                self.catalog_refused_tx
                    .send_modify(|next| *next = next.saturating_add(1));
            }
        }

        fn enter(&self, _span: &lody_telemetry::tracing::span::Id) {}
        fn exit(&self, _span: &lody_telemetry::tracing::span::Id) {}
    }

    // Keep >= 2 live dispatchers registered while this thread-local subscriber is
    // active so `tracing-core`'s `has_just_one` fast path cannot let a concurrent
    // test thread (with `NoSubscriber`) register a callsite as `Interest::never()`.
    let _keep_multi_dispatch = lody_telemetry::tracing::Dispatch::new(
        lody_telemetry::tracing::subscriber::NoSubscriber::new(),
    );
    let (ws_a_stopped_tx, mut ws_a_stopped_rx) = tokio::sync::watch::channel(0u32);
    let (bootstrapped_tx, mut bootstrapped_rx) = tokio::sync::watch::channel(0u32);
    let (catalog_refused_tx, mut catalog_refused_rx) = tokio::sync::watch::channel(0u32);
    let _sub_guard = lody_telemetry::tracing::subscriber::set_default(BridgeEventSubscriber {
        ws_a_stopped_tx,
        bootstrapped_tx,
        catalog_refused_tx,
    });

    let handle = bridge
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
    wait_watch_at_least(&mut ws_a_stopped_rx, 1, 30).await;
    wait_watch_at_least(&mut ws_b_sse_rx, 1, 30).await;
    wait_watch_at_least(&mut bootstrapped_rx, 1, 30).await;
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
    wait_watch_at_least(&mut catalog_refused_rx, 1, 30).await;
    wait_http_idle(&state.in_flight, &mut idle_rx, 30).await;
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
