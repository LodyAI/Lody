use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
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
    let token = body.args.get("token").and_then(Value::as_str).unwrap_or("");
    if let Err(err) = check_cli_token(token, &st.expected_token) {
        return Json(err);
    }
    Json(json!({ "status": "success", "value": {} }))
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

    // >= 30_000ms healthy live connection resets backoff to attempt 0.
    let reset_delay = backoff.on_connection_closed(Some(100_000), 130_000, None);
    assert_eq!(backoff.attempt(), 0);
    assert_eq!(reset_delay, Duration::from_millis(500));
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
    presence_total_tx: tokio::sync::watch::Sender<u32>,
    presence_gen2_tx: tokio::sync::watch::Sender<u32>,
    revoked_mint_tx: tokio::sync::watch::Sender<u32>,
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
            "workspaces": [{ "id": "ws_cloud_1", "name": "Cloud WS", "slug": "cloud", "role": "owner" }]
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
        return Err(StatusCode::UNAUTHORIZED);
    }
    if q.live.as_deref() == Some("sse") {
        if auth == "Bearer tok_gen1" {
            st.crdt_sse_gen1_hits.fetch_add(1, Ordering::SeqCst);
        } else if auth == "Bearer tok_gen2" {
            st.crdt_sse_gen2_hits.fetch_add(1, Ordering::SeqCst);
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
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let expected = st.active_token.lock().clone();
    if st.reject_all_tokens.load(Ordering::SeqCst) || auth != format!("Bearer {expected}") {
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

async fn wait_watch_at_least(rx: &mut tokio::sync::watch::Receiver<u32>, min: u32, max_secs: u64) {
    for _ in 0..(max_secs * 4) {
        if *rx.borrow_and_update() >= min {
            return;
        }
        tokio::select! {
            res = rx.changed() => {
                if res.is_ok() && *rx.borrow_and_update() >= min {
                    return;
                }
            }
            () = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }
    assert!(
        *rx.borrow() >= min,
        "timed out waiting for watch >= {min}, current={}",
        *rx.borrow()
    );
}

#[tokio::test(flavor = "current_thread")]
async fn cloud_bridge_presence_stays_online_past_initial_token_ttl_and_revokes_on_second_401() {
    tokio::time::pause();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let (presence_total_tx, mut presence_total_rx) = tokio::sync::watch::channel(0u32);
    let (presence_gen2_tx, mut presence_gen2_rx) = tokio::sync::watch::channel(0u32);
    let (revoked_mint_tx, mut revoked_mint_rx) = tokio::sync::watch::channel(0u32);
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
        presence_total_tx,
        presence_gen2_tx,
        revoked_mint_tx,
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
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let p = temp.path().to_path_buf();
        move || b.bootstrap_catalog(&p, "m_cloud_1").unwrap().unwrap()
    })
    .await
    .unwrap();

    let handle = bridge
        .start(RemoteSyncContext {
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

    // Wait deterministically via level-triggered watch for initial bootstrap + presence POST.
    wait_watch_at_least(&mut presence_total_rx, 1, 30).await;
    assert!(mock_state.presence_posts_total.load(Ordering::SeqCst) >= 1);

    // Advance virtual clock + virtual time in 250ms auto-advanced steps so in-flight HTTP I/O
    // finishes without tripping reqwest's 10s connect / 20s request timers or timing out on jitter.
    *mock_state.active_token.lock() = "tok_gen2".to_string();
    clock.advance_ms(95_000);
    wait_watch_at_least(&mut presence_gen2_rx, 1, 45).await;
    for _ in 0..120 {
        if mock_state.crdt_sse_gen2_hits.load(Ordering::SeqCst) >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    assert!(
        mock_state.presence_posts_with_gen2.load(Ordering::SeqCst) >= 1,
        "presence heartbeat must stay online past initial TTL via AuthCell refresh"
    );
    assert!(
        mock_state.crdt_sse_gen2_hits.load(Ordering::SeqCst) >= 1,
        "crdt sse must also rotate to refreshed AuthCell token"
    );

    // Now force server to reject ALL tokens (so freshly minted gen3 also returns 401 -> Revoked).
    mock_state.reject_all_tokens.store(true, Ordering::SeqCst);
    let mints_before_revoke = mock_state.token_mint_count.load(Ordering::SeqCst);
    clock.advance_ms(20_000);
    wait_watch_at_least(&mut revoked_mint_rx, 1, 45).await;
    tokio::task::yield_now().await;
    let mints_after_revoke = mock_state.token_mint_count.load(Ordering::SeqCst);
    assert!(
        mints_after_revoke <= mints_before_revoke + 1,
        "revoked workspace must stop refreshing after new generation 401"
    );
    let posts_after_revoke = mock_state.presence_posts_total.load(Ordering::SeqCst);
    for _ in 0..180 {
        tokio::time::sleep(Duration::from_millis(250)).await;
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
