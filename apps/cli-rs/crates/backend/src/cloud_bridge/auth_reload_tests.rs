use super::*;
use crate::cloud_bridge::{CloudCoordinator, CloudSyncHandle};
use crate::cloud_config::{CloudCredentials, CloudEnvConfig, CloudSessionConfig};
use crate::cloud_link::{SecretString, TokenSnapshot};
use crate::convex_client::ConvexAsyncClient;
use crate::fake_rooms::FakeRooms;
use crate::loro_streams::StreamsHttpClient;
use axum::extract::State;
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
use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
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
    revoked_token_workspaces: Mutex<BTreeSet<String>>,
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
        &FakeRooms::default(),
    )
}

fn build_coordinator_with_sync(
    origin: &str,
    data_dir: &Path,
    initial_token: &str,
    user_id: &str,
    initial_workspaces: &[&str],
    sync_port: Arc<dyn DataPlaneSyncPort>,
    rooms: &FakeRooms,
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
    let coord = Arc::new(CloudCoordinator {
        cloud_user_id: Mutex::new(user_id.to_string()),
        known_cloud_workspaces: Mutex::new(
            initial_workspaces
                .iter()
                .map(|s| ((*s).to_string(), "owner".into()))
                .collect(),
        ),
        ..CloudCoordinator::new(
            RemoteSyncContext {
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
            CloudSessionRuntime::new(convex, cfg, Some(env), None, data_dir.to_path_buf()),
            streams,
            Arc::new(rooms.clone()),
            root_cancel.clone(),
        )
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
    assert!(matches!(step3, CatalogRefreshStep::StopRevoked(_)));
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
    let rooms = FakeRooms::default();
    rooms.forbid("ws_403_meta", DataPlaneRoom::Meta);
    let refused_session = DataPlaneRoom::Doc {
        doc_id: "session-sess-403".to_string(),
    };
    rooms.forbid("ws_healthy", refused_session.clone());
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;

    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({ "token": "cli_tok_ok", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();

    let (coord, root_cancel, _clock) = build_coordinator_with_sync(
        &origin,
        dir.path(),
        "cli_tok_ok",
        "user_a",
        &["ws_healthy"],
        Arc::new(NoopSyncPort),
        &rooms,
    );
    let meta_pulled = |ws: &str| {
        let meta = (ws.to_string(), DataPlaneRoom::Meta);
        rooms.log().pulled.contains(&meta)
    };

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
    assert!(
        !meta_pulled("ws_403_reg"),
        "403 registration must never proceed to protected Meta"
    );

    // 3. Workspace 403 on Meta bootstrap tears down its half-bootstrapped link while keeping ws_healthy alive.
    coord.bootstrap_workspace("ws_403_meta").await;
    assert!(meta_pulled("ws_403_meta"), "test must reach the refusal");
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
        handle.sync_room_for_read_blocking("ws_healthy", refused_session, 2_000, 5_000)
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
async fn engine_tokens_use_reloaded_credentials_and_do_not_keep_the_bridge_alive() {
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

    let rooms = FakeRooms::default();
    let (coord, root_cancel, _clock) = build_coordinator_with_sync(
        &origin,
        dir.path(),
        "cli_tok_old",
        "user_a",
        &["ws_alpha"],
        Arc::new(NoopSyncPort),
        &rooms,
    );
    let link = coord.get_or_create_workspace_link(
        "ws_alpha",
        TokenSnapshot {
            token: SecretString::new("stale"),
            gateway_base_url: origin.clone(),
            generation: 1,
            exp_ms: 0,
        },
    );
    let tokens = rooms.tokens("ws_alpha");
    let minted = tokens.token(Some("stale")).await.expect("fresh token");
    assert_eq!(*minted.token, "streams_tok_ws_alpha");
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_new"
    );

    let bridge = Arc::downgrade(&coord);
    root_cancel.cancel();
    drop((link, coord));
    assert!(bridge.upgrade().is_none(), "kept alive by its own tokens");
    assert!(tokens.token(Some("streams_tok_ws_alpha")).await.is_err());

    server.abort();
}

#[tokio::test]
async fn today_writes_follow_catalog_roles() {
    let dir = tempfile::tempdir().unwrap();
    let (coord, cancel, _) =
        build_coordinator("http://localhost", dir.path(), "test", "alice", &["ws"]);
    assert!(coord.authorize_today_write("ws").is_ok());
    assert!(coord.authorize_today_write("other").is_err());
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
    let revocation = match step {
        CatalogRefreshStep::StopRevoked(proof) => proof,
        other => panic!("expected StopRevoked, got {other:?}"),
    };
    assert!(coord.auth_revoked.load(Ordering::SeqCst));
    coord.handle_auth_revoked(&revocation);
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
    coord.session.remote_lifecycle.write().on_auth_revoked = Some(Arc::new(move |proof| {
        revoked_capture
            .lock()
            .push(proof.rejected_token().to_string());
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
    let revocation = match step_1 {
        CatalogRefreshStep::StopRevoked(proof) => proof,
        _ => match coord.refresh_catalog_once(&mut consecutive_401).await {
            CatalogRefreshStep::StopRevoked(proof) => proof,
            other => panic!("expected StopRevoked, got {other:?}"),
        },
    };
    assert_eq!(revoked_tokens.lock().as_slice(), &["cli_tok_1".to_string()]);
    assert_eq!(
        clear_rejected_cloud_credentials(dir.path(), &revocation),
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
        .on_auth_revoked = Some(Arc::new(move |proof| {
        revoked_offline
            .lock()
            .push(proof.rejected_token().to_string());
    }));
    let mut offline_401 = 0u32;
    let step_offline = coord_offline.refresh_catalog_once(&mut offline_401).await;
    assert!(matches!(step_offline, CatalogRefreshStep::Retry { .. }));
    assert!(revoked_tokens.lock().is_empty());
    assert!(creds_path.exists());

    cancel_offline.cancel();
    root_cancel.cancel();
}

#[tokio::test]
async fn plain_401_retries_without_revoking_disconnecting_or_clearing_creds_and_recovers() {
    let state = Arc::new(MockAuthServerState::default());
    *state.catalog_user_id.lock() = "user_a".to_string();
    *state.catalog_workspaces.lock() = vec!["ws_alpha".to_string()];
    state
        .valid_cli_tokens
        .lock()
        .insert("cli_tok_1".to_string());
    state
        .valid_cli_tokens
        .lock()
        .insert("cli_tok_2".to_string());
    *state.catalog_status_override.lock() = Some(StatusCode::UNAUTHORIZED);
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;

    let dir = tempfile::tempdir().unwrap();
    let creds_path = dir.path().join("credentials.json");
    std::fs::write(
        &creds_path,
        json!({ "token": "cli_tok_1", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();

    let revoked_workspaces: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let revoked_ws_capture = Arc::clone(&revoked_workspaces);
    let hook_fired = Arc::new(AtomicU32::new(0));
    let hook_capture = Arc::clone(&hook_fired);
    let (mut coord_arc, root_cancel, clock) =
        build_coordinator(&origin, dir.path(), "cli_tok_1", "user_a", &["ws_alpha"]);
    let coord = Arc::get_mut(&mut coord_arc).expect("unique coord");
    coord.ctx.on_workspace_access_revoked = Some(Arc::new(move |ws: &WorkspaceId| {
        revoked_ws_capture.lock().push(ws.0.clone());
    }));
    coord.session.remote_lifecycle.write().on_auth_revoked = Some(Arc::new(move |_proof| {
        hook_capture.fetch_add(1, Ordering::SeqCst);
    }));
    let coord = coord_arc;

    let link = coord.get_or_create_workspace_link(
        "ws_alpha",
        TokenSnapshot {
            token: SecretString::new("stream-tok"),
            gateway_base_url: origin.clone(),
            generation: 1,
            exp_ms: clock.now_epoch_ms().as_u64() + 300_000,
        },
    );

    // 5 consecutive plain HTTP 401s (no revocation code) must all Retry slowly without revoking.
    let mut consecutive_401 = 0u32;
    let mut delays = Vec::new();
    for _ in 0..5 {
        let step = coord.refresh_catalog_once(&mut consecutive_401).await;
        match step {
            CatalogRefreshStep::Retry { retry_after_ms } => delays.push(retry_after_ms),
            other => panic!("plain 401 must retry, got {other:?}"),
        }
        assert!(!coord.auth_revoked.load(Ordering::SeqCst));
        assert!(!link.cancel.is_cancelled());
        assert!(!link.auth.is_revoked());
        assert!(revoked_workspaces.lock().is_empty());
        assert_eq!(hook_fired.load(Ordering::SeqCst), 0);
        assert!(creds_path.exists());
    }
    assert!(
        delays
            .iter()
            .flatten()
            .all(|&ms| (5_000..=60_000).contains(&ms)),
        "plain 401 retries must be slow and capped: {delays:?}"
    );

    // Rotating to a new credential that also gets a plain HTTP 401 must still Retry (not revoke).
    std::fs::write(
        &creds_path,
        json!({ "token": "cli_tok_2", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();
    let step_after_rotate = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert!(
        matches!(step_after_rotate, CatalogRefreshStep::Retry { .. }),
        "plain 401 after reload must still retry, got {step_after_rotate:?}"
    );
    assert!(!coord.auth_revoked.load(Ordering::SeqCst));
    assert!(!link.cancel.is_cancelled());
    assert_eq!(hook_fired.load(Ordering::SeqCst), 0);
    assert!(creds_path.exists());

    // Service recovers without re-login -> catalog refresh succeeds and resets counter.
    *state.catalog_status_override.lock() = None;
    let recovered = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert_eq!(recovered, CatalogRefreshStep::Ok);
    assert_eq!(consecutive_401, 0);
    assert!(!coord.auth_revoked.load(Ordering::SeqCst));
    assert!(!link.cancel.is_cancelled());

    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn manual_recheck_probes_once_even_when_auth_revoked_is_set() {
    let state = Arc::new(MockAuthServerState::default());
    *state.catalog_user_id.lock() = "user_a".to_string();
    *state.catalog_workspaces.lock() = vec!["ws_alpha".to_string()];
    // Initially token is invalid -> explicit AUTH_REVOKED parks refresh_catalog_loop.
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({ "token": "cli_tok_1", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();

    let (coord, root_cancel, _clock) =
        build_coordinator(&origin, dir.path(), "cli_tok_1", "user_a", &["ws_alpha"]);
    let loop_coord = Arc::clone(&coord);
    let loop_task = tokio::spawn(async move {
        loop_coord.refresh_catalog_loop().await;
    });

    // Wake until the loop subscribes, hits AUTH_REVOKED, and parks in StopRevoked.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !coord.auth_revoked.load(Ordering::SeqCst) {
            assert!(coord.trigger_cloud_recheck_internal());
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("expected loop to enter auth_revoked");

    // Server accepts the SAME token again; credentials.json is NOT changed.
    state
        .valid_cli_tokens
        .lock()
        .insert("cli_tok_1".to_string());
    let calls_before = state.catalog_calls.load(Ordering::SeqCst);
    assert!(coord.trigger_cloud_recheck_internal());

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while coord.auth_revoked.load(Ordering::SeqCst)
            || state.catalog_calls.load(Ordering::SeqCst) <= calls_before
        {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("manual recheck must probe once and recover when server accepts");
    assert!(state.catalog_calls.load(Ordering::SeqCst) > calls_before);

    root_cancel.cancel();
    drop(loop_task.await);
    server.abort();
}

#[tokio::test]
async fn explicit_valid_false_revocation_stops_disconnects_and_clears_creds() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new().route(
        "/api/query",
        post(|| async {
            (
                StatusCode::OK,
                Json(json!({
                    "status": "success",
                    "value": { "valid": false, "userId": null, "workspaces": [] }
                })),
            )
        }),
    );
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let dir = tempfile::tempdir().unwrap();
    let creds_path = dir.path().join("credentials.json");
    std::fs::write(
        &creds_path,
        json!({ "token": "cli_tok_revoked", "user": { "id": "user_a" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();

    let revoked_workspaces: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let ws_cap = Arc::clone(&revoked_workspaces);
    let hook_proofs = Arc::new(Mutex::new(Vec::new()));
    let hook_cap = Arc::clone(&hook_proofs);

    let (mut coord_arc, root_cancel, clock) = build_coordinator(
        &origin,
        dir.path(),
        "cli_tok_revoked",
        "user_a",
        &["ws_alpha"],
    );
    let coord = Arc::get_mut(&mut coord_arc).expect("unique coord");
    coord.ctx.on_workspace_access_revoked = Some(Arc::new(move |ws: &WorkspaceId| {
        ws_cap.lock().push(ws.0.clone());
    }));
    coord.session.remote_lifecycle.write().on_auth_revoked = Some(Arc::new(move |proof| {
        hook_cap.lock().push(proof);
    }));
    let coord = coord_arc;
    let link = coord.get_or_create_workspace_link(
        "ws_alpha",
        TokenSnapshot {
            token: SecretString::new("stream-tok"),
            gateway_base_url: origin.clone(),
            generation: 1,
            exp_ms: clock.now_epoch_ms().as_u64() + 300_000,
        },
    );

    let mut consecutive_401 = 0u32;
    let step = coord.refresh_catalog_once(&mut consecutive_401).await;
    let revocation = match step {
        CatalogRefreshStep::StopRevoked(proof) => proof,
        other => panic!("expected StopRevoked, got {other:?}"),
    };
    assert_eq!(
        revocation.reason(),
        &crate::cloud_config::ExplicitRevocationReason::TokenInvalid
    );
    assert!(coord.auth_revoked.load(Ordering::SeqCst));
    coord.handle_auth_revoked(&revocation);
    assert!(link.cancel.is_cancelled());
    assert_eq!(
        revoked_workspaces.lock().as_slice(),
        &["ws_alpha".to_string()]
    );
    assert_eq!(hook_proofs.lock().len(), 1);
    assert_eq!(
        crate::cloud_config::clear_rejected_cloud_credentials(dir.path(), &revocation),
        crate::cloud_config::RejectedCredentialCleanupResult::Cleared
    );
    assert!(!creds_path.exists());

    // Plain 401 cannot construct ExplicitCredentialRevocation.
    assert!(
        crate::cloud_config::ExplicitCredentialRevocation::from_port_error(
            "cli_tok_revoked",
            &PortError::with_code(lody_ports::ErrorCode::Unauthorized, "plain 401"),
        )
        .is_none()
    );

    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn account_switch_on_reload_is_rejected_without_deleting_new_account_creds() {
    let state = Arc::new(MockAuthServerState::default());
    *state.catalog_user_id.lock() = "user_a".to_string();
    *state.catalog_workspaces.lock() = vec!["ws_alpha".to_string()];
    *state.catalog_status_override.lock() = Some(StatusCode::UNAUTHORIZED);
    let (origin, server) = spawn_mock_server(Arc::clone(&state)).await;

    let dir = tempfile::tempdir().unwrap();
    let creds_path = dir.path().join("credentials.json");
    // Credentials file now belongs to a different account (user_b).
    std::fs::write(
        &creds_path,
        json!({ "token": "cli_tok_bob", "user": { "id": "user_b" }, "serverOrigin": origin })
            .to_string(),
    )
    .unwrap();

    let (coord, root_cancel, _clock) = build_coordinator(
        &origin,
        dir.path(),
        "cli_tok_alice",
        "user_a",
        &["ws_alpha"],
    );
    let mut consecutive_401 = 0u32;
    let step = coord.refresh_catalog_once(&mut consecutive_401).await;
    assert!(
        matches!(step, CatalogRefreshStep::Retry { .. }),
        "plain 401 with mismatched reload must not fabricate revocation: {step:?}"
    );
    assert!(
        creds_path.exists(),
        "must never delete another account's credentials.json"
    );
    assert_eq!(
        coord.current_convex().config().credentials.token,
        "cli_tok_alice"
    );

    // Explicit account-mismatch cleanup targeting alice's old token also preserves bob's file.
    let proof =
        crate::cloud_config::ExplicitCredentialRevocation::account_mismatch("cli_tok_alice");
    assert_eq!(
        crate::cloud_config::clear_rejected_cloud_credentials(dir.path(), &proof),
        crate::cloud_config::RejectedCredentialCleanupResult::NotCurrent
    );
    assert!(creds_path.exists());

    root_cancel.cancel();
    server.abort();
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

    fn roost_is_plaintext_sync_allowed(&self, _workspace_id: &WorkspaceId) -> PortResult<bool> {
        Ok(true)
    }
}

#[tokio::test]
async fn deleted_sessions_are_never_downloaded_again() {
    use super::super::test_support::{context, coordinator, token};

    let rooms = FakeRooms::default();
    let port = Arc::new(DeletedSessionSyncPort("session-gone"));
    let coord = coordinator(context(port), &rooms);
    let link = coord.get_or_create_workspace_link("ws", token(1));
    let handle = Arc::new(CloudSyncHandle {
        coordinator: Arc::clone(&coord),
        root_cancel: coord.root_cancel.clone(),
        rt: tokio::runtime::Handle::current(),
    });
    let read = async |room: DataPlaneRoom| {
        let handle = Arc::clone(&handle);
        let read = move || handle.sync_room_for_read_blocking("ws", room, 5_000, 5_000);
        tokio::task::spawn_blocking(read).await.expect("read")
    };
    for session_id in ["gone", "here"] {
        let doc_id = format!("session-{session_id}");
        read(DataPlaneRoom::Doc { doc_id }).await.expect("control");
        let session_id = session_id.to_string();
        let history = read(DataPlaneRoom::RoostStream { session_id }).await;
        history.expect("history");
    }

    let pulled = rooms.log().pulled;
    assert!(!format!("{pulled:?}").contains("gone"), "{pulled:?}");
    assert!(format!("{pulled:?}").contains("session-here"), "{pulled:?}");
    link.shutdown();
}
