use super::*;
use crate::cloud_bridge::{CloudCoordinator, CloudSyncHandle};
use crate::cloud_config::{CloudCredentials, CloudEnvConfig, CloudSessionConfig};
use crate::cloud_link::{SecretString, TokenSnapshot};
use crate::cloud_monitor::CloudMachineMonitor;
use crate::convex_client::ConvexAsyncClient;
use crate::loro_streams::StreamsHttpClient;
use crate::roost_transport::RoostTransportCoordinator;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use lody_ports::{
    BackendNetworkPolicy, ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom,
    DataPlaneSyncPort, DataPlaneSyncResult, PortErrorKind, PortResult, RemoteCatalogBootstrap,
    RemoteCatalogWorkspace, RemoteSyncContext, SequentialIdGenerator, VirtualClock, WorkspaceId,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

struct NoopSyncPort;

impl DataPlaneSyncPort for NoopSyncPort {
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
        _delta: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(None)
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

#[derive(Default)]
struct MockAuthServerState {
    valid_cli_tokens: Mutex<BTreeSet<String>>,
    expired_cli_tokens: Mutex<BTreeSet<String>>,
    catalog_status_override: Mutex<Option<StatusCode>>,
    catalog_workspaces: Mutex<Vec<String>>,
    catalog_user_id: Mutex<String>,
    forbidden_register_workspaces: Mutex<BTreeSet<String>>,
    forbidden_meta_workspaces: Mutex<BTreeSet<String>>,
    forbidden_session_streams: Mutex<BTreeSet<String>>,
    revoked_token_workspaces: Mutex<BTreeSet<String>>,
    meta_stream_hits: Mutex<BTreeMap<String, u32>>,
    session_stream_hits: AtomicU32,
    catalog_calls: AtomicU32,
}

async fn handle_query(
    State(st): State<Arc<MockAuthServerState>>,
    Json(body): Json<Value>,
) -> Response {
    st.catalog_calls.fetch_add(1, Ordering::SeqCst);
    if let Some(status) = *st.catalog_status_override.lock() {
        return (
            status,
            Json(json!({ "status": "error", "errorMessage": format!("override {status}") })),
        )
            .into_response();
    }
    let token = body
        .pointer("/args/token")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !st.valid_cli_tokens.lock().contains(token) {
        if st.expired_cli_tokens.lock().contains(token) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "status": "error",
                    "errorCode": "AUTH_EXPIRED",
                    "errorMessage": "cli token expired"
                })),
            )
                .into_response();
        }
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "status": "error",
                "errorCode": "AUTH_REVOKED",
                "errorMessage": "cli token unauthorized"
            })),
        )
            .into_response();
    }
    let user_id = st.catalog_user_id.lock().clone();
    let workspaces: Vec<Value> = st
        .catalog_workspaces
        .lock()
        .iter()
        .map(|ws| {
            json!({
                "id": ws,
                "name": ws,
                "slug": ws,
                "role": "owner",
                "contentMode": "plaintext",
                "contentModeVersion": 1,
            })
        })
        .collect();
    (
        StatusCode::OK,
        Json(json!({
            "status": "success",
            "value": {
                "valid": true,
                "userId": user_id,
                "workspaces": workspaces,
            }
        })),
    )
        .into_response()
}

async fn handle_mutation(
    State(st): State<Arc<MockAuthServerState>>,
    Json(body): Json<Value>,
) -> Response {
    let token = body
        .pointer("/args/cliToken")
        .and_then(Value::as_str)
        .unwrap_or("");
    let ws = body
        .pointer("/args/workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !st.valid_cli_tokens.lock().contains(token) {
        if st.expired_cli_tokens.lock().contains(token) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "status": "error",
                    "errorCode": "AUTH_EXPIRED",
                    "errorMessage": "cli token expired"
                })),
            )
                .into_response();
        }
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "status": "error",
                "errorCode": "AUTH_REVOKED",
                "errorMessage": "cli token unauthorized"
            })),
        )
            .into_response();
    }
    if st.forbidden_register_workspaces.lock().contains(ws) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "status": "error", "errorCode": "FORBIDDEN", "errorMessage": "workspace forbidden" })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(json!({
            "status": "success",
            "value": { "success": true, "existing": false, "sharedWithTeam": false }
        })),
    )
        .into_response()
}

async fn handle_time() -> Response {
    (
        StatusCode::OK,
        Json(json!({ "serverTimeMs": 1_760_000_000_000_u64 })),
    )
        .into_response()
}

async fn handle_mint_token(
    State(st): State<Arc<MockAuthServerState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    let ws = body
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if st.revoked_token_workspaces.lock().contains(ws)
        || !st.valid_cli_tokens.lock().contains(bearer)
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "status": "error", "errorCode": "UNAUTHORIZED", "errorMessage": "revoked" })),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(json!({
            "token": format!("streams_tok_{ws}"),
            "expiresIn": 3600,
        })),
    )
        .into_response()
}

async fn handle_stream_get(
    State(st): State<Arc<MockAuthServerState>>,
    AxumPath(stream_id): AxumPath<String>,
) -> Response {
    let ws = stream_id.split(':').next().unwrap_or("");
    if stream_id.ends_with(":meta") {
        *st.meta_stream_hits
            .lock()
            .entry(ws.to_string())
            .or_default() += 1;
        if st.forbidden_meta_workspaces.lock().contains(ws) {
            return (StatusCode::FORBIDDEN, "workspace meta forbidden").into_response();
        }
    } else if stream_id.contains(":s:") || stream_id.contains(":sh:") {
        st.session_stream_hits.fetch_add(1, Ordering::SeqCst);
    }
    if st.forbidden_session_streams.lock().contains(&stream_id) {
        return (StatusCode::FORBIDDEN, "session stream forbidden").into_response();
    }
    (
        StatusCode::OK,
        [("Stream-Next-Offset", "00000000000000000001")],
        Vec::<u8>::new(),
    )
        .into_response()
}

async fn spawn_mock_server(
    state: Arc<MockAuthServerState>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new()
        .route("/api/query", post(handle_query))
        .route("/api/mutation", post(handle_mutation))
        .route("/api/time", get(handle_time))
        .route("/api/loro-streams/token", post(handle_mint_token))
        .route("/ds/lody/{stream_id}", get(handle_stream_get))
        .route("/ds/lody/{stream_id}/bootstrap", get(handle_stream_get))
        .route("/gw/ds/lody/{stream_id}", get(handle_stream_get))
        .route("/gw/ds/lody/{stream_id}/bootstrap", get(handle_stream_get))
        .with_state(state);
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    (origin, server)
}

fn build_coordinator(
    origin: &str,
    data_dir: &Path,
    initial_token: &str,
    user_id: &str,
    initial_workspaces: &[&str],
) -> (Arc<CloudCoordinator>, CancellationToken, Arc<VirtualClock>) {
    build_coordinator_with_sync(
        origin,
        data_dir,
        initial_token,
        user_id,
        initial_workspaces,
        Arc::new(NoopSyncPort),
    )
}

fn build_coordinator_with_sync(
    origin: &str,
    data_dir: &Path,
    initial_token: &str,
    user_id: &str,
    initial_workspaces: &[&str],
    sync_port: Arc<dyn DataPlaneSyncPort>,
) -> (Arc<CloudCoordinator>, CancellationToken, Arc<VirtualClock>) {
    let cfg = CloudSessionConfig {
        auth_base_url: origin.to_string(),
        convex_base_url: origin.to_string(),
        api_base_url: origin.to_string(),
        ws_enabled: false,
        credentials: CloudCredentials {
            token: initial_token.to_string(),
            user_id: Some(user_id.to_string()),
            machine_id: Some("m_test".to_string()),
            machine_name: Some("TestBox".to_string()),
        },
        network: BackendNetworkPolicy::default(),
    };
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.to_string()),
        auth_site_url: Some(origin.to_string()),
        server_url: Some(origin.to_string()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
    let streams = StreamsHttpClient::new(&cfg.network).unwrap();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let root_cancel = CancellationToken::new();
    let roost = Arc::new(
        RoostTransportCoordinator::new(
            Arc::clone(&sync_port),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            Arc::new(|_, _| {}),
            Arc::new(NoopPushSink),
            streams.clone(),
            &cfg.network,
            Arc::clone(&convex),
            "m_test".to_string(),
        )
        .unwrap(),
    );
    let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
    let coord = Arc::new(CloudCoordinator {
        ctx: RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: data_dir.to_path_buf(),
            machine_id: "m_test".to_string(),
            default_machine_name: "TestBox".to_string(),
            cli_version: "0.1.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap: RemoteCatalogBootstrap {
                user_id: user_id.to_string(),
                machine_name: Some("TestBox".to_string()),
                workspaces: initial_workspaces
                    .iter()
                    .map(|ws| RemoteCatalogWorkspace {
                        workspace_id: (*ws).to_string(),
                        name: (*ws).to_string(),
                        slug: (*ws).to_string(),
                        role: "owner".to_string(),
                    })
                    .collect(),
            },
            sync_port,
            local_push_sink: Arc::new(NoopPushSink),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        },
        session: CloudSessionRuntime::new(convex, cfg, Some(env), None, data_dir.to_path_buf()),
        streams,
        roost,
        monitor: CloudMachineMonitor::new(
            "m_test".to_string(),
            None,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap(),
        ),
        presence_instance_id: "inst_test".to_string(),
        root_cancel: root_cancel.clone(),
        auth_revoked: Arc::new(AtomicBool::new(false)),
        e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
        cloud_user_id: Mutex::new(user_id.to_string()),
        workspace_links: Mutex::new(BTreeMap::new()),
        sync_machines: Mutex::new(BTreeMap::new()),
        rooms: Mutex::new(BTreeMap::new()),
        synced_schedules: Mutex::new(BTreeSet::new()),
        room_sync_generations: Mutex::new(BTreeMap::new()),
        synced_remote_flocks: Mutex::new(BTreeSet::new()),
        session_watchers: Mutex::new(BTreeMap::new()),
        pending_offline_rooms: Mutex::new(BTreeMap::new()),
        retained_observers: Mutex::new(BTreeMap::new()),
        bootstrap_inflight: Mutex::new(BTreeSet::new()),
        known_cloud_workspaces: Mutex::new(
            initial_workspaces
                .iter()
                .map(|s| ((*s).to_string(), "owner".into()))
                .collect(),
        ),
        e2ee_workspace_roles: Arc::new(RwLock::new(BTreeMap::new())),
        active_session_presence: Mutex::new(BTreeMap::new()),
        on_working_presence_heartbeat: Arc::new(RwLock::new(None)),
        presence_states: Mutex::new(BTreeMap::new()),
        registration: crate::cloud_bridge::registration::CloudRegistrationTracker::default(),
        registration_wakeup_tx,
        _registration_wakeup_rx,
        catalog_wakeup_tx,
        _catalog_wakeup_rx,
        link_ready_tx,
        _link_ready_rx,
    });
    (coord, root_cancel, clock)
}

#[tokio::test]
async fn single_401_recovers_via_bound_reload_and_explicit_revocation_isolates_domain() {
    let state = Arc::new(MockAuthServerState::default());
    *state.catalog_user_id.lock() = "user_a".to_string();
    *state.catalog_workspaces.lock() = vec!["ws_healthy".to_string(), "ws_revoked".to_string()];
    state
        .valid_cli_tokens
        .lock()
        .insert("cli_tok_2".to_string());
    state
        .expired_cli_tokens
        .lock()
        .insert("cli_tok_1".to_string());
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;

    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({ "token": "cli_tok_1", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();

    let (coord, root_cancel, _clock) = build_coordinator(
        &origin,
        dir.path(),
        "cli_tok_1",
        "user_a",
        &["ws_healthy", "ws_revoked"],
    );

    // Pre-create healthy and revoked workspace links to test isolation.
    let healthy_link = coord.get_or_create_workspace_link(
        "ws_healthy",
        TokenSnapshot {
            token: SecretString::new("streams_healthy_1"),
            gateway_base_url: origin.clone(),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
    );
    let revoked_link = coord.get_or_create_workspace_link(
        "ws_revoked",
        TokenSnapshot {
            token: SecretString::new("streams_revoked_1"),
            gateway_base_url: origin.clone(),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
    );

    // 1. Single 401 when disk still holds stale cli_tok_1 must NOT permanently stop catalog discovery.
    let mut consecutive_401 = 0;
    let step1 = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert!(matches!(step1, CatalogRefreshStep::Retry { .. }));
    assert_eq!(consecutive_401, 1);
    assert!(!coord.auth_revoked.load(Ordering::SeqCst));

    // 2. Host rotates credentials.json with valid bound cli_tok_2 -> catalog discovery self-heals!
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({ "token": "cli_tok_2", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();
    let step2 = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert_eq!(step2, CatalogRefreshStep::Ok);
    assert_eq!(consecutive_401, 0);
    assert!(!coord.auth_revoked.load(Ordering::SeqCst));
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_2"
    );

    // 3. Single-workspace revocation isolates ONLY ws_revoked without harming ws_healthy.
    state
        .revoked_token_workspaces
        .lock()
        .insert("ws_revoked".to_string());
    let ws_rev_err = revoked_link
        .auth
        .on_unauthorized(1, "401 ws_revoked", coord.as_ref())
        .await
        .expect_err("explicit workspace revocation fails");
    assert!(ws_rev_err.disposition.is_auth_revoked());
    assert!(revoked_link.auth.is_revoked());
    assert!(revoked_link.cancel.is_cancelled());
    assert!(!healthy_link.auth.is_revoked());
    assert!(!healthy_link.cancel.is_cancelled());

    // Healthy workspace still refreshes cleanly using reloaded cli_tok_2.
    let refreshed_healthy = healthy_link
        .auth
        .on_unauthorized(1, "transient 401", coord.as_ref())
        .await
        .expect("healthy workspace refreshes");
    assert_eq!(refreshed_healthy.generation, 2);
    assert_eq!(
        refreshed_healthy.token.expose_secret(),
        "streams_tok_ws_healthy"
    );

    // 4. Explicit account-level revocation: even after reloading cli_tok_3, server still returns 401 -> StopRevoked!
    state.valid_cli_tokens.lock().clear();
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({ "token": "cli_tok_3", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();
    let step3 = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert_eq!(step3, CatalogRefreshStep::StopRevoked);
    assert!(coord.auth_revoked.load(Ordering::SeqCst));

    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn forbidden_403_fails_closed_without_killing_catalog_discovery_or_healthy_workspaces() {
    let state = Arc::new(MockAuthServerState::default());
    *state.catalog_user_id.lock() = "user_a".to_string();
    *state.catalog_workspaces.lock() = vec!["ws_healthy".to_string()];
    state
        .valid_cli_tokens
        .lock()
        .insert("cli_tok_ok".to_string());
    state
        .forbidden_register_workspaces
        .lock()
        .insert("ws_403_reg".to_string());
    state
        .forbidden_meta_workspaces
        .lock()
        .insert("ws_403_meta".to_string());
    state
        .forbidden_session_streams
        .lock()
        .insert("ws_healthy:s:sess-403".to_string());
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;

    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({ "token": "cli_tok_ok", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();

    let (coord, root_cancel, _clock) =
        build_coordinator(&origin, dir.path(), "cli_tok_ok", "user_a", &["ws_healthy"]);

    let healthy_link = coord.get_or_create_workspace_link(
        "ws_healthy",
        TokenSnapshot {
            token: SecretString::new("streams_healthy"),
            gateway_base_url: origin.clone(),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
    );

    // 1. Catalog 403 must fail closed (never remove healthy workspaces) AND NOT terminate discovery.
    *state.catalog_status_override.lock() = Some(StatusCode::FORBIDDEN);
    let mut consecutive_401 = 0;
    let step_403 = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert!(matches!(step_403, CatalogRefreshStep::Retry { .. }));
    assert!(!coord.auth_revoked.load(Ordering::SeqCst));
    assert!(coord.workspace_link_for("ws_healthy").is_some());
    assert!(!healthy_link.cancel.is_cancelled());

    // Once 403 clears, catalog discovery resumes cleanly on the very next tick.
    *state.catalog_status_override.lock() = None;
    let step_recovered = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert_eq!(step_recovered, CatalogRefreshStep::Ok);

    // 2. Workspace 403 on upsert_machine_registration fails closed BEFORE creating link or touching Meta.
    let reg_err = coord
        .try_bootstrap_workspace_once("ws_403_reg")
        .await
        .expect_err("403 on machine registration must fail closed");
    assert_eq!(reg_err.kind, PortErrorKind::Forbidden);
    assert!(coord.workspace_link_for("ws_403_reg").is_none());
    assert_eq!(
        state
            .meta_stream_hits
            .lock()
            .get("ws_403_reg")
            .copied()
            .unwrap_or(0),
        0,
        "403 registration must never proceed to protected Meta stream"
    );

    // 3. Workspace 403 on Meta bootstrap tears down its half-bootstrapped link while keeping ws_healthy alive.
    coord.bootstrap_workspace("ws_403_meta").await;
    assert!(
        state
            .meta_stream_hits
            .lock()
            .get("ws_403_meta")
            .copied()
            .unwrap_or(0)
            >= 1,
        "test must hit the 403 Meta stream endpoint"
    );
    assert!(
        coord.workspace_link_for("ws_403_meta").is_none(),
        "403 Meta bootstrap must remove half-bootstrapped link so protected ops cannot proceed"
    );
    assert!(coord.workspace_link_for("ws_healthy").is_some());
    assert!(!healthy_link.cancel.is_cancelled());
    assert!(!healthy_link.auth.is_revoked());

    // 4. sync_room_for_read_blocking must propagate 403 Forbidden rather than degrading to Ok(()).
    let handle = CloudSyncHandle {
        coordinator: Arc::clone(&coord),
        root_cancel: root_cancel.clone(),
        rt: tokio::runtime::Handle::current(),
    };
    let read_err = tokio::task::spawn_blocking(move || {
        handle.sync_room_for_read_blocking(
            "ws_healthy",
            DataPlaneRoom::Doc {
                doc_id: "session-sess-403".to_string(),
            },
            2_000,
            5_000,
        )
    })
    .await
    .unwrap()
    .expect_err("403 on session room read must fail closed");
    assert_eq!(read_err.kind, PortErrorKind::Forbidden);

    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn credential_reload_rejects_mismatched_account_server_or_workspace_and_preserves_active_session()
 {
    let state = Arc::new(MockAuthServerState::default());
    *state.catalog_user_id.lock() = "user_a".to_string();
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;

    let dir = tempfile::tempdir().unwrap();
    let (coord, root_cancel, _clock) =
        build_coordinator(&origin, dir.path(), "cli_tok_a", "user_a", &["ws_alpha"]);

    // 1. Cross-account credentials on disk -> strictly rejected; active token stays cli_tok_a.
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({ "token": "cli_tok_b", "user": { "id": "user_b" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();
    match coord.try_reload_bound_credentials(Some("ws_alpha")) {
        CredentialReloadOutcome::Rejected(err) => assert_eq!(err.kind, PortErrorKind::Forbidden),
        _ => panic!("expected cross-account reload to be rejected"),
    }
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_a"
    );

    // 2. Cross-server credentials on disk -> strictly rejected.
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({
            "token": "cli_tok_other_srv",
            "user": { "id": "user_a" },
            "serverOrigin": "https://other-env.example"
        })
        .to_string(),
    )
    .unwrap();
    match coord.try_reload_bound_credentials(Some("ws_alpha")) {
        CredentialReloadOutcome::Rejected(err) => assert_eq!(err.kind, PortErrorKind::Forbidden),
        _ => panic!("expected cross-server reload to be rejected"),
    }
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_a"
    );

    // 3. Cross-workspace credentials on disk -> strictly rejected.
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({
            "token": "cli_tok_ws_beta",
            "user": { "id": "user_a" },
            "serverOrigin": origin,
            "workspaceId": "ws_beta"
        })
        .to_string(),
    )
    .unwrap();
    match coord.try_reload_bound_credentials(Some("ws_alpha")) {
        CredentialReloadOutcome::Rejected(err) => assert_eq!(err.kind, PortErrorKind::Forbidden),
        _ => panic!("expected cross-workspace reload to be rejected"),
    }
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_a"
    );

    // 4. Cross-account RemoteCatalogBootstrap reconciliation is strictly rejected.
    let reconciled = coord
        .reconcile_cloud_catalog(RemoteCatalogBootstrap {
            user_id: "user_b".to_string(),
            machine_name: None,
            workspaces: vec![RemoteCatalogWorkspace {
                workspace_id: "ws_hijack".to_string(),
                name: "Hijack".to_string(),
                slug: "hijack".to_string(),
                role: "owner".to_string(),
            }],
        })
        .await;
    assert!(!reconciled);
    assert_eq!(*coord.cloud_user_id.lock(), "user_a");
    assert!(coord.known_cloud_workspaces.lock().contains_key("ws_alpha"));
    assert!(
        !coord
            .known_cloud_workspaces
            .lock()
            .contains_key("ws_hijack")
    );

    root_cancel.cancel();
    server.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn roost_refresher_reloads_bound_credentials_and_drops_without_arc_cycle() {
    let st = Arc::new(MockAuthServerState::default());
    st.expired_cli_tokens
        .lock()
        .insert("cli_tok_old".to_string());
    st.valid_cli_tokens.lock().insert("cli_tok_new".to_string());
    *st.catalog_user_id.lock() = "user_a".to_string();
    *st.catalog_workspaces.lock() = vec!["ws_alpha".to_string()];

    let (origin, server) = spawn_mock_server(Arc::clone(&st)).await;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({
            "token": "cli_tok_new",
            "user": { "id": "user_a" },
            "serverOrigin": origin,
            "workspaceId": "ws_alpha"
        })
        .to_string(),
    )
    .unwrap();

    let (coord, root_cancel, _clock) =
        build_coordinator(&origin, dir.path(), "cli_tok_old", "user_a", &["ws_alpha"]);
    coord.bind_roost_token_refresher();

    let refresher = coord.roost.current_token_refresher();
    let minted = refresher
        .fetch_workspace_token("ws_alpha")
        .await
        .expect("roost token refresh should reload bound credentials after 401");
    assert_eq!(minted.token, "streams_tok_ws_alpha");
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_new"
    );

    // Ensure binding the refresher does not create an Arc<CloudCoordinator> reference cycle.
    let weak_coord = Arc::downgrade(&coord);
    root_cancel.cancel();
    drop(coord);
    assert!(
        weak_coord.upgrade().is_none(),
        "CloudCoordinator must drop cleanly without an Arc cycle through RoostTransportCoordinator"
    );
    let err = refresher
        .fetch_workspace_token("ws_alpha")
        .await
        .expect_err("dropped coordinator refresher should fail cleanly");
    assert_eq!(err.kind, PortErrorKind::Unavailable);

    server.abort();
}

#[tokio::test]
async fn today_writes_follow_catalog_roles_and_route_encoded_members() {
    let dir = tempfile::tempdir().unwrap();
    let (coord, cancel, _) =
        build_coordinator("http://localhost", dir.path(), "test", "alice", &["ws"]);
    assert!(coord.authorize_today_write("ws").is_ok());
    assert!(coord.authorize_today_write("other").is_err());
    assert_eq!(
        coord
            .doc_push_url("http://localhost", "ws", "today-local%3Aa-b-2026-12-15")
            .as_deref(),
        Some("http://localhost/ds/lody/ws%3Atd%3Alocal%253Aa-b%3A2026-12-15")
    );
    assert_eq!(
        coord.doc_push_url("http://localhost", "ws", "today-a:b-2026-12-15"),
        None
    );
    let mut catalog = coord.ctx.bootstrap.clone();
    catalog.workspaces[0].role = " Viewer ".into();
    assert!(coord.reconcile_cloud_catalog(catalog).await);
    assert_eq!(
        coord.authorize_today_write("ws").unwrap_err().kind,
        PortErrorKind::Forbidden
    );
    cancel.cancel();
}

#[tokio::test]
async fn in_memory_desktop_host_session_never_reloads_disk_credentials_and_uses_host_reloader() {
    let state = Arc::new(MockAuthServerState::default());
    *state.catalog_user_id.lock() = "user_desktop".to_string();
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;
    let dir = tempfile::tempdir().unwrap();

    // Seed valid V3 on-disk credentials with real `token` field.
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({
            "version": 3,
            "token": "cli_tok_from_disk",
            "user": { "id": "user_desktop" },
            "serverOrigin": origin
        })
        .to_string(),
    )
    .unwrap();

    struct StubReloader {
        next: Mutex<Option<CloudCredentials>>,
    }

    #[async_trait::async_trait]
    impl InMemoryCredentialReloader for StubReloader {
        async fn reload_credentials(
            &self,
            _force_refresh: bool,
        ) -> PortResult<Option<CloudCredentials>> {
            Ok(self.next.lock().clone())
        }
    }

    let reloader = Arc::new(StubReloader {
        next: Mutex::new(None),
    });
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.clone()),
        auth_site_url: Some(origin.clone()),
        server_url: Some(origin.clone()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let initial_creds = CloudCredentials {
        token: "cli_tok_desktop_initial".to_string(),
        user_id: Some("user_desktop".to_string()),
        machine_id: Some("m-test".to_string()),
        machine_name: Some("test-host".to_string()),
    };
    let cfg = CloudSessionConfig::from_env_and_credentials(&env, initial_creds, None).expect("cfg");
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
    let session = CloudSessionRuntime::new_in_memory(
        convex,
        cfg,
        Some(env),
        None,
        dir.path().to_path_buf(),
        Some(Arc::clone(&reloader) as Arc<dyn InMemoryCredentialReloader>),
    );
    let (coord_base, root_cancel, _clock) = build_coordinator(
        &origin,
        dir.path(),
        "cli_tok_desktop_initial",
        "user_desktop",
        &["ws_alpha"],
    );
    let coord = Arc::new(CloudCoordinator {
        session,
        ..Arc::try_unwrap(coord_base).ok().expect("unique coord")
    });

    // 1. Sync reload NEVER reads disk credentials.json (even when same-user V3 token is on disk).
    assert!(matches!(
        coord.try_reload_bound_credentials(Some("ws_alpha")),
        CredentialReloadOutcome::Unchanged
    ));
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_desktop_initial"
    );

    // 2. Async reload with host reloader returning None stays Unchanged (never falls back to disk).
    assert!(matches!(
        coord
            .try_reload_bound_credentials_async(Some("ws_alpha"), true)
            .await,
        CredentialReloadOutcome::Unchanged
    ));
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_desktop_initial"
    );

    // 3. Async reload with host reloader returning a foreign user is Rejected.
    *reloader.next.lock() = Some(CloudCredentials {
        token: "cli_tok_foreign".to_string(),
        user_id: Some("user_foreign".to_string()),
        machine_id: Some("m-test".to_string()),
        machine_name: Some("test-host".to_string()),
    });
    assert!(matches!(
        coord
            .try_reload_bound_credentials_async(Some("ws_alpha"), true)
            .await,
        CredentialReloadOutcome::Rejected(err) if err.kind == PortErrorKind::Forbidden
    ));
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_desktop_initial"
    );

    // 4. Async reload with host reloader returning a fresh key for the same desktop user succeeds.
    *reloader.next.lock() = Some(CloudCredentials {
        token: "cli_tok_desktop_refreshed".to_string(),
        user_id: Some("user_desktop".to_string()),
        machine_id: Some("m-test".to_string()),
        machine_name: Some("test-host".to_string()),
    });
    assert!(matches!(
        coord
            .try_reload_bound_credentials_async(Some("ws_alpha"), true)
            .await,
        CredentialReloadOutcome::Updated(_, _)
    ));
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_desktop_refreshed"
    );

    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn workspace_removal_closes_link_cancels_turns_and_persists_workspace_catalog() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(MockAuthServerState::default());
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;
    let revoked_workspaces = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let revoked_capture = Arc::clone(&revoked_workspaces);
    let (mut coord_arc, root_cancel, clock) = build_coordinator(
        &origin,
        dir.path(),
        "cli_tok_1",
        "user_a",
        &["ws_keep", "ws_drop"],
    );
    let coord = Arc::get_mut(&mut coord_arc).expect("unique coord");
    coord.ctx.on_workspace_access_revoked = Some(Arc::new(move |ws: &WorkspaceId| {
        revoked_capture.lock().push(ws.0.clone());
    }));
    let coord = coord_arc;

    let now_ms = clock.now_epoch_ms().as_u64();
    let snap = TokenSnapshot {
        token: SecretString::new("stream-tok"),
        gateway_base_url: origin.clone(),
        generation: 1,
        exp_ms: now_ms + 300_000,
    };
    let _link_keep = coord.get_or_create_workspace_link("ws_keep", snap.clone());
    let link_drop = coord.get_or_create_workspace_link("ws_drop", snap);

    coord
        .reconcile_cloud_catalog(RemoteCatalogBootstrap {
            user_id: "user_a".to_string(),
            machine_name: Some("TestBox".to_string()),
            workspaces: vec![
                RemoteCatalogWorkspace {
                    workspace_id: "ws_keep".to_string(),
                    name: "Old Keep Name".to_string(),
                    slug: "old-keep".to_string(),
                    role: "owner".to_string(),
                },
                RemoteCatalogWorkspace {
                    workspace_id: "ws_drop".to_string(),
                    name: "Dropped Workspace".to_string(),
                    slug: "dropped".to_string(),
                    role: "member".to_string(),
                },
            ],
        })
        .await;
    assert!(revoked_workspaces.lock().is_empty());

    let ok = coord
        .reconcile_cloud_catalog(RemoteCatalogBootstrap {
            user_id: "user_a".to_string(),
            machine_name: Some("TestBox".to_string()),
            workspaces: vec![RemoteCatalogWorkspace {
                workspace_id: "ws_keep".to_string(),
                name: "Renamed Keep".to_string(),
                slug: "renamed-keep".to_string(),
                role: "owner".to_string(),
            }],
        })
        .await;
    assert!(ok);
    assert!(
        link_drop.cancel.is_cancelled(),
        "removed workspace link must be shut down"
    );
    assert!(coord.workspace_link_for("ws_drop").is_none());
    assert!(coord.workspace_link_for("ws_keep").is_some());
    assert_eq!(
        revoked_workspaces.lock().as_slice(),
        &["ws_drop".to_string()],
        "only the removed workspace must cancel active turns"
    );

    let raw = std::fs::read_to_string(dir.path().join("workspace-catalog.json"))
        .expect("workspace-catalog.json persisted");
    let doc: Value = serde_json::from_str(&raw).expect("valid workspace-catalog.json");
    assert_eq!(doc["identity"]["userId"], "user_a");
    assert_eq!(doc["machine"]["machineId"], "m_test");
    let workspaces = doc["workspaces"].as_array().expect("workspaces array");
    let keep = workspaces
        .iter()
        .find(|w| w["workspaceId"] == "ws_keep")
        .expect("ws_keep present");
    assert_eq!(keep["name"], "Renamed Keep");
    assert_eq!(keep["slug"], "renamed-keep");
    assert_eq!(keep["state"], "active");
    let drop_row = workspaces
        .iter()
        .find(|w| w["workspaceId"] == "ws_drop")
        .expect("ws_drop retained as remote_missing");
    assert_eq!(drop_row["state"], "remote_missing");
    assert!(drop_row["remoteMissingAt"].as_u64().is_some());

    drop(state);
    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn stop_revoked_closes_active_links_and_cancels_turns_while_network_errors_keep_offline_work_running()
 {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(MockAuthServerState::default());
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;
    let revoked_workspaces = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let revoked_capture = Arc::clone(&revoked_workspaces);
    let (mut coord_arc, root_cancel, clock) =
        build_coordinator(&origin, dir.path(), "cli_tok_1", "user_a", &["ws_alpha"]);
    let coord = Arc::get_mut(&mut coord_arc).expect("unique coord");
    coord.ctx.on_workspace_access_revoked = Some(Arc::new(move |ws: &WorkspaceId| {
        revoked_capture.lock().push(ws.0.clone());
    }));
    let coord = coord_arc;

    let now_ms = clock.now_epoch_ms().as_u64();
    let snap = TokenSnapshot {
        token: SecretString::new("stream-tok"),
        gateway_base_url: origin.clone(),
        generation: 1,
        exp_ms: now_ms + 300_000,
    };
    let link = coord.get_or_create_workspace_link("ws_alpha", snap);

    *state.catalog_status_override.lock() = Some(StatusCode::INTERNAL_SERVER_ERROR);
    let mut consecutive_unauthorized = 0;
    let step = coord
        .refresh_catalog_once(&mut consecutive_unauthorized)
        .await;
    assert!(matches!(step, CatalogRefreshStep::Retry { .. }));
    assert!(!coord.auth_revoked.load(Ordering::SeqCst));
    assert!(
        !link.cancel.is_cancelled(),
        "network/5xx failure must keep workspace link open for offline continuity"
    );
    assert!(
        revoked_workspaces.lock().is_empty(),
        "network/5xx failure must never cancel active turns"
    );

    *state.catalog_status_override.lock() = None;
    let step = coord
        .refresh_catalog_once(&mut consecutive_unauthorized)
        .await;
    assert!(matches!(step, CatalogRefreshStep::StopRevoked));
    assert!(coord.auth_revoked.load(Ordering::SeqCst));
    coord.handle_auth_revoked();
    assert!(
        link.cancel.is_cancelled(),
        "StopRevoked must close active workspace links"
    );
    assert!(coord.workspace_link_for("ws_alpha").is_none());
    assert_eq!(
        revoked_workspaces.lock().as_slice(),
        &["ws_alpha".to_string()],
        "StopRevoked must cancel active turns in active workspaces"
    );

    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn auth_revoked_hook_fires_only_on_stop_revoked_and_preserves_creds_on_403_or_unreachable() {
    use crate::cloud_config::{RejectedCredentialCleanupResult, clear_rejected_cloud_credentials};

    let state = Arc::new(MockAuthServerState::default());
    let (base_url, server) = spawn_mock_server(Arc::clone(&state)).await;
    let dir = tempfile::tempdir().unwrap();
    let creds_path = dir.path().join("credentials.json");
    std::fs::write(&creds_path, r#"{"token":"cli_tok_1","userId":"u_test"}"#).unwrap();

    let (coord, root_cancel, _sync) =
        build_coordinator(&base_url, dir.path(), "cli_tok_1", "u_test", &[]);
    let revoked_tokens: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let revoked_capture = Arc::clone(&revoked_tokens);
    coord.session.remote_lifecycle.write().on_auth_revoked = Some(Arc::new(move |tok| {
        revoked_capture.lock().push(tok);
    }));

    // 1. 403 Forbidden must NOT fire the revocation hook or clear credentials.json.
    *state.catalog_status_override.lock() = Some(StatusCode::FORBIDDEN);
    let mut consecutive_401 = 0u32;
    let step_403 = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert!(matches!(step_403, CatalogRefreshStep::Retry { .. }));
    assert!(revoked_tokens.lock().is_empty());
    assert!(creds_path.exists());

    // 2. Explicit 401 revocation (StopRevoked) fires the hook with the rejected token;
    //    compare-and-clear removes credentials.json when it still holds that token.
    *state.catalog_status_override.lock() = None;
    let step_1 = coord.refresh_catalog_once(&mut consecutive_401).await;
    let step_revoked = if matches!(step_1, CatalogRefreshStep::StopRevoked) {
        step_1
    } else {
        coord.refresh_catalog_once(&mut consecutive_401).await
    };
    assert_eq!(step_revoked, CatalogRefreshStep::StopRevoked);
    assert_eq!(revoked_tokens.lock().as_slice(), &["cli_tok_1".to_string()]);
    assert_eq!(
        clear_rejected_cloud_credentials(dir.path(), "cli_tok_1"),
        RejectedCredentialCleanupResult::Cleared
    );
    assert!(!creds_path.exists());

    // 3. Unreachable server must NOT fire the revocation hook or clear credentials.json.
    std::fs::write(&creds_path, r#"{"token":"cli_tok_2","userId":"u_test"}"#).unwrap();
    revoked_tokens.lock().clear();
    server.abort();
    let (coord_offline, cancel_offline, _sync_offline) =
        build_coordinator("http://127.0.0.1:1", dir.path(), "cli_tok_2", "u_test", &[]);
    let revoked_offline = Arc::clone(&revoked_tokens);
    coord_offline
        .session
        .remote_lifecycle
        .write()
        .on_auth_revoked = Some(Arc::new(move |tok| {
        revoked_offline.lock().push(tok);
    }));
    let mut offline_401 = 0u32;
    let step_offline = coord_offline.refresh_catalog_once(&mut offline_401).await;
    assert!(matches!(step_offline, CatalogRefreshStep::Retry { .. }));
    assert!(revoked_tokens.lock().is_empty());
    assert!(creds_path.exists());

    cancel_offline.cancel();
    root_cancel.cancel();
}

struct DeletedSessionSyncPort(&'static str);

impl DataPlaneSyncPort for DeletedSessionSyncPort {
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
        _delta: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    fn is_meta_doc_deleted(&self, _workspace_id: &WorkspaceId, doc_id: &str) -> PortResult<bool> {
        Ok(doc_id == self.0)
    }
}

#[tokio::test]
async fn deleted_session_rooms_are_not_redownloaded_by_sync_or_watchers() {
    let state = Arc::new(MockAuthServerState::default());
    state.valid_cli_tokens.lock().insert("cli_tok".to_string());
    *state.catalog_user_id.lock() = "user_a".to_string();
    *state.catalog_workspaces.lock() = vec!["ws_del".to_string()];
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;

    let dir = tempfile::tempdir().unwrap();
    let (coord, root_cancel, _clock) = build_coordinator_with_sync(
        &origin,
        dir.path(),
        "cli_tok",
        "user_a",
        &["ws_del"],
        Arc::new(DeletedSessionSyncPort("session-del-1")),
    );
    let link = coord.get_or_create_workspace_link(
        "ws_del",
        TokenSnapshot {
            token: SecretString::new("streams_tok_ws_del"),
            gateway_base_url: origin.clone(),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
    );

    // 1. Session watchers (Loro Doc and Roost) refuse to start for a deleted session.
    assert!(
        coord
            .request_session_watcher(
                Arc::clone(&link),
                &origin,
                "del-1".to_string(),
                crate::cloud_bridge::SessionWatcherDemand::TransientRead { retain_ms: 5_000 },
            )
            .is_none()
    );
    assert!(!coord.roost.request_session_sync(
        Arc::clone(&link),
        &origin,
        "del-1".to_string(),
        crate::roost_transport::RoostSessionDemand::TransientRead { retain_ms: 5_000 },
    ));

    // 2. On-demand read sync for both Loro Doc and Roost returns Ok(()) without hitting the stream.
    let handle = CloudSyncHandle {
        coordinator: Arc::clone(&coord),
        root_cancel: root_cancel.clone(),
        rt: tokio::runtime::Handle::current(),
    };
    let h1 = CloudSyncHandle {
        coordinator: Arc::clone(&handle.coordinator),
        root_cancel: handle.root_cancel.clone(),
        rt: handle.rt.clone(),
    };
    tokio::task::spawn_blocking(move || {
        h1.sync_room_for_read_blocking(
            "ws_del",
            DataPlaneRoom::Doc {
                doc_id: "session-del-1".to_string(),
            },
            2_000,
            5_000,
        )
    })
    .await
    .unwrap()
    .unwrap();
    let h2 = CloudSyncHandle {
        coordinator: Arc::clone(&handle.coordinator),
        root_cancel: handle.root_cancel.clone(),
        rt: handle.rt.clone(),
    };
    tokio::task::spawn_blocking(move || {
        h2.sync_room_for_read_blocking(
            "ws_del",
            DataPlaneRoom::RoostStream {
                session_id: "del-1".to_string(),
            },
            2_000,
            5_000,
        )
    })
    .await
    .unwrap()
    .unwrap();

    // 3. Direct bootstrap_room_from_remote refuses a deleted Loro session room.
    let room = DataPlaneRoom::Doc {
        doc_id: "session-del-1".to_string(),
    };
    let url = coord.session_doc_url_for_workspace(&origin, "ws_del", "del-1");
    let entry = coord.register_room_entry("ws_del", room.clone(), url, false, false);
    let err = coord
        .bootstrap_room_from_remote("ws_del", &room, &entry, &link)
        .await
        .expect_err("deleted session must not bootstrap from remote");
    assert_eq!(err.kind, PortErrorKind::NotFound);

    assert_eq!(
        state.session_stream_hits.load(Ordering::SeqCst),
        0,
        "no stream fetch may occur for a deleted session"
    );

    // 4. Non-deleted session (e.g. absent `e` row) is NOT blocked by the re-download guard.
    let absent_room = DataPlaneRoom::Doc {
        doc_id: "session-absent-e".to_string(),
    };
    let absent_url = coord.session_doc_url_for_workspace(&origin, "ws_del", "absent-e");
    let absent_entry = coord.register_room_entry(
        "ws_del",
        absent_room.clone(),
        absent_url.clone(),
        false,
        false,
    );
    let absent_res = coord
        .bootstrap_room_from_remote("ws_del", &absent_room, &absent_entry, &link)
        .await;
    assert!(
        absent_res.is_ok(),
        "non-deleted session bootstrap must reach server and succeed: url={absent_url} res={absent_res:?} hits={}",
        state.session_stream_hits.load(Ordering::SeqCst)
    );
    assert!(
        state.session_stream_hits.load(Ordering::SeqCst) >= 1,
        "non-deleted session must hit stream endpoint: url={absent_url}"
    );

    root_cancel.cancel();
    server.abort();
}
