use crate::cloud_auth::{
    DaemonStartAuthPreflight, check_daemon_start_auth_preflight, login_with_credential_blocking,
    resolve_cloud_auth_endpoints,
};
use crate::cloud_bridge::registration::CloudRegistrationTracker;
use crate::cloud_bridge::{CloudCoordinator, CloudSessionRuntime, CloudSyncHandle};
use crate::cloud_config::{CloudCredentials, CloudEnvConfig, CloudSessionConfig};
use crate::cloud_monitor::CloudMachineMonitor;
use crate::convex_client::ConvexAsyncClient;
use crate::loro_streams::StreamsHttpClient;
use crate::roost_transport::RoostTransportCoordinator;
use axum::extract::{Path as AxumPath, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use lody_ports::{
    BackendNetworkPolicy, ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom,
    DataPlaneSyncPort, DataPlaneSyncResult, ErrorCode, LocalMachineRegistration, PortResult,
    RemoteCatalogBootstrap, RemoteCatalogWorkspace, RemoteMachinePresence, RemoteRegistrationState,
    RemoteSyncContext, RemoteSyncHandle, SequentialIdGenerator, VirtualClock, WorkspaceId,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct TrackingSyncPort {
    registered_machines: Mutex<Vec<(String, String)>>,
    exported_rooms: Mutex<Vec<(String, String)>>,
    imported_rooms: Mutex<Vec<(String, String)>>,
}

impl DataPlaneSyncPort for TrackingSyncPort {
    fn export_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        _have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        let label = format!("{room:?}");
        self.exported_rooms
            .lock()
            .push((workspace_id.0.clone(), label));
        let payload = match room {
            DataPlaneRoom::Doc { doc_id } if doc_id.starts_with("today-") => {
                Some(DataPlaneDelta::DocUpdate {
                    data_base64: "AQID".to_string(),
                })
            }
            _ => None,
        };
        Ok(DataPlaneSyncResult {
            payload,
            server_version: Some("1".to_string()),
        })
    }

    fn import_room_delta(
        &self,
        workspace_id: &WorkspaceId,
        room: &DataPlaneRoom,
        _delta: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.imported_rooms
            .lock()
            .push((workspace_id.0.clone(), format!("{room:?}")));
        Ok(None)
    }

    fn register_local_machine(
        &self,
        workspace_id: &WorkspaceId,
        reg: &LocalMachineRegistration,
    ) -> PortResult<()> {
        self.registered_machines
            .lock()
            .push((workspace_id.0.clone(), reg.machine_id.clone()));
        Ok(())
    }

    fn encode_cloud_machine_presence(
        &self,
        _mid: &str,
        _instance: &str,
        _now: u64,
        _resources: Option<&Value>,
    ) -> PortResult<Option<String>> {
        Ok(Some("cHJlc2VuY2U=".to_string()))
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
struct FakeCloudState {
    user_id: Mutex<String>,
    valid_tokens: Mutex<BTreeSet<String>>,
    pairing_tokens: Mutex<BTreeMap<String, String>>,
    workspaces: Mutex<Vec<String>>,
    /// Workspaces whose `upsertMachineRegistrationFromCliToken` currently returns HTTP 500 `Server Error`.
    upsert_server_error_workspaces: Mutex<BTreeSet<String>>,
    /// Workspaces whose `upsertMachineRegistrationFromCliToken` currently returns HTTP 403 `Forbidden`.
    upsert_forbidden_workspaces: Mutex<BTreeSet<String>>,
    /// Registered `(workspace_id, machine_id)` pairs stored in the fake backend.
    registered: Mutex<BTreeSet<(String, String)>>,
    presence_posts: Mutex<Vec<String>>,
    ds_gets: Mutex<Vec<String>>,
    ds_posts: Mutex<Vec<String>>,
    today_payloads: Mutex<BTreeMap<String, Vec<u8>>>,
    validate_unavailable: AtomicBool,
    exchange_requests: Mutex<Vec<Value>>,
}

async fn fake_query(State(st): State<Arc<FakeCloudState>>, Json(body): Json<Value>) -> Response {
    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
    let tok = args
        .get("token")
        .or_else(|| args.get("cliToken"))
        .and_then(Value::as_str)
        .unwrap_or("");

    if path == "deviceAuth:validateCliToken" {
        if st.validate_unavailable.load(Ordering::SeqCst) {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "status": "error", "errorMessage": "Server unavailable" })),
            )
                .into_response();
        }
        if st.valid_tokens.lock().contains(tok) {
            let uid = st.user_id.lock().clone();
            return Json(json!({
                "status": "success",
                "value": {
                    "valid": true,
                    "userId": uid,
                    "user": { "id": uid, "email": "dev@lody.test", "name": "Dev" }
                }
            }))
            .into_response();
        }
        return Json(json!({
            "status": "success",
            "value": { "valid": false, "reason": "invalid_token" }
        }))
        .into_response();
    }

    if !st.valid_tokens.lock().contains(tok) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "status": "error", "errorMessage": "invalid token" })),
        )
            .into_response();
    }

    match path {
        "deviceAuth:listMyWorkspacesForCliToken" => {
            let uid = st.user_id.lock().clone();
            let workspaces: Vec<Value> = st
                .workspaces
                .lock()
                .iter()
                .map(|ws| json!({ "id": ws, "name": ws, "slug": ws, "role": "owner" }))
                .collect();
            Json(json!({
                "status": "success",
                "value": { "valid": true, "userId": uid, "workspaces": workspaces }
            }))
            .into_response()
        }
        "machines:canUseMachineFromCliToken" => {
            let ws = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mid = args
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if st.registered.lock().contains(&(ws, mid)) {
                Json(json!({ "status": "success", "value": { "allowed": true } })).into_response()
            } else {
                Json(json!({
                    "status": "success",
                    "value": { "allowed": false, "reason": "machine_not_registered" }
                }))
                .into_response()
            }
        }
        _ => Json(json!({ "status": "success", "value": null })).into_response(),
    }
}

async fn fake_mutation(State(st): State<Arc<FakeCloudState>>, Json(body): Json<Value>) -> Response {
    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
    let tok = args
        .get("cliToken")
        .or_else(|| args.get("token"))
        .and_then(Value::as_str)
        .unwrap_or("");

    if !st.valid_tokens.lock().contains(tok) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "status": "error", "errorMessage": "invalid token" })),
        )
            .into_response();
    }

    if path == "machines:upsertMachineRegistrationFromCliToken" {
        let ws = args
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mid = args
            .get("machineId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if st.upsert_forbidden_workspaces.lock().contains(&ws) {
            return (
                StatusCode::FORBIDDEN,
                Json(
                    json!({ "status": "error", "errorMessage": "Machine registration forbidden" }),
                ),
            )
                .into_response();
        }
        if st.upsert_server_error_workspaces.lock().contains(&ws) {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "status": "error", "errorMessage": "Server Error" })),
            )
                .into_response();
        }
        st.registered.lock().insert((ws, mid));
        return Json(json!({
            "status": "success",
            "value": { "success": true, "existing": false, "sharedWithTeam": false }
        }))
        .into_response();
    }
    Json(json!({ "status": "success", "value": { "success": true } })).into_response()
}

async fn fake_pairing_exchange(
    State(st): State<Arc<FakeCloudState>>,
    Json(body): Json<Value>,
) -> Response {
    st.exchange_requests.lock().push(body.clone());
    let token = body.get("token").and_then(Value::as_str).unwrap_or("");
    if let Some(api_key) = st.pairing_tokens.lock().remove(token) {
        Json(json!({ "apiKey": api_key })).into_response()
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid or expired pairing token" })),
        )
            .into_response()
    }
}

async fn fake_streams_token(
    State(st): State<Arc<FakeCloudState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    if !st.valid_tokens.lock().contains(bearer) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized" })),
        )
            .into_response();
    }
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("127.0.0.1");
    let ws = body
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    Json(json!({
        "token": format!("streams_tok_{ws}"),
        "gatewayBaseUrl": format!("http://{host}"),
        "expiresInSecs": 300
    }))
    .into_response()
}

async fn fake_ds_get(
    State(st): State<Arc<FakeCloudState>>,
    AxumPath(tail): AxumPath<String>,
) -> Response {
    st.ds_gets.lock().push(tail.clone());
    let body = st
        .today_payloads
        .lock()
        .iter()
        .find(|(k, _)| tail.contains(k.as_str()))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    (
        StatusCode::OK,
        [("stream-next-offset", "1"), ("stream-up-to-date", "true")],
        body,
    )
        .into_response()
}

async fn fake_ds_post(
    State(st): State<Arc<FakeCloudState>>,
    AxumPath(tail): AxumPath<String>,
    RawQuery(query): RawQuery,
) -> Response {
    if query
        .as_deref()
        .is_some_and(|q| q.contains("ephemeral=presence"))
    {
        st.presence_posts.lock().push(tail);
    } else {
        st.ds_posts.lock().push(tail);
    }
    (StatusCode::NO_CONTENT, Vec::<u8>::new()).into_response()
}

async fn spawn_fake_cloud(state: Arc<FakeCloudState>) -> String {
    let app = Router::new()
        .route("/api/query", post(fake_query))
        .route("/api/mutation", post(fake_mutation))
        .route(
            "/api/cli/machine-pairing/exchange",
            post(fake_pairing_exchange),
        )
        .route("/api/loro-streams/token", post(fake_streams_token))
        .route("/ds/{*tail}", get(fake_ds_get).post(fake_ds_post))
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    format!("http://{addr}")
}

fn make_coordinator(
    base_url: &str,
    data_dir: &Path,
    token: &str,
    workspaces: &[&str],
    sync_port: Arc<TrackingSyncPort>,
) -> (Arc<CloudCoordinator>, Arc<CloudSyncHandle>) {
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(base_url.to_string()),
        auth_site_url: Some(base_url.to_string()),
        server_url: Some(base_url.to_string()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let cfg = CloudSessionConfig {
        auth_base_url: base_url.to_string(),
        convex_base_url: base_url.to_string(),
        api_base_url: base_url.to_string(),
        ws_enabled: false,
        credentials: CloudCredentials {
            token: token.to_string(),
            user_id: Some("u_reg".to_string()),
            machine_id: Some("m_reg".to_string()),
            machine_name: Some("RegBox".to_string()),
        },
        network: BackendNetworkPolicy::default(),
    };
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
    let streams = StreamsHttpClient::new(&cfg.network).unwrap();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let root_cancel = CancellationToken::new();
    let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
    let roost = Arc::new(
        RoostTransportCoordinator::new(
            Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            Arc::new(|_, _| {}),
            Arc::new(NoopPushSink),
            streams.clone(),
            &cfg.network,
            Arc::clone(&convex),
            "m_reg".to_string(),
        )
        .unwrap(),
    );
    let coord = Arc::new(CloudCoordinator {
        ctx: RemoteSyncContext {
            preview_control: None,
            provider_check: None,
            data_dir: data_dir.to_path_buf(),
            machine_id: "m_reg".to_string(),
            default_machine_name: "RegBox".to_string(),
            cli_version: "0.1.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap: RemoteCatalogBootstrap {
                user_id: "u_reg".to_string(),
                machine_name: Some("RegBox".to_string()),
                workspaces: workspaces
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
            clock,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        },
        session: CloudSessionRuntime::new(convex, cfg, Some(env), None, data_dir.to_path_buf()),
        streams,
        roost,
        monitor: CloudMachineMonitor::new(
            "m_reg".to_string(),
            None,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
            StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap(),
        ),
        presence_instance_id: "pres-1".to_string(),
        root_cancel: root_cancel.clone(),
        auth_revoked: Arc::new(AtomicBool::new(false)),
        e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
        cloud_user_id: Mutex::new("u_reg".to_string()),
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
            workspaces
                .iter()
                .map(|ws| ((*ws).to_string(), "owner".to_string()))
                .collect(),
        ),
        active_session_presence: Mutex::new(BTreeMap::new()),
        presence_states: Mutex::new(BTreeMap::new()),
        registration: CloudRegistrationTracker::default(),
        registration_wakeup_tx,
        _registration_wakeup_rx,
        catalog_wakeup_tx,
        _catalog_wakeup_rx,
        link_ready_tx,
        _link_ready_rx,
    });
    let handle = Arc::new(CloudSyncHandle {
        coordinator: Arc::clone(&coord),
        root_cancel,
        rt: tokio::runtime::Handle::current(),
    });
    (coord, handle)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn registration_server_error_prevents_online_keeps_sibling_healthy_and_recovers() {
    let st = Arc::new(FakeCloudState::default());
    *st.user_id.lock() = "u_reg".to_string();
    st.valid_tokens.lock().insert("tok_reg_1".to_string());
    *st.workspaces.lock() = vec!["ws_failing".to_string(), "ws_healthy".to_string()];
    st.upsert_server_error_workspaces
        .lock()
        .insert("ws_failing".to_string());
    let base_url = spawn_fake_cloud(Arc::clone(&st)).await;

    let tmp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let (coord, handle) = make_coordinator(
        &base_url,
        tmp.path(),
        "tok_reg_1",
        &["ws_failing", "ws_healthy"],
        Arc::clone(&sync_port),
    );

    // Spawn bootstrap for both workspaces concurrently via the real coordinator path.
    assert!(coord.reserve_workspace_bootstrap("ws_healthy"));
    let c1 = Arc::clone(&coord);
    tokio::spawn(async move {
        c1.bootstrap_workspace_reserved("ws_healthy".to_string())
            .await
    });
    assert!(coord.reserve_workspace_bootstrap("ws_failing"));
    let c2 = Arc::clone(&coord);
    tokio::spawn(async move {
        c2.bootstrap_workspace_reserved("ws_failing".to_string())
            .await
    });

    // Wait for ws_healthy to come online AND ws_failing to record at least 1 NotRegistered attempt.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let diag = handle.cloud_diagnostics().expect("cloud diagnostics");
            let healthy_ready = diag.workspaces.iter().any(|w| {
                w.workspace_id == "ws_healthy" && w.state == RemoteRegistrationState::Registered
            });
            let failing_recorded = diag.workspaces.iter().any(|w| {
                w.workspace_id == "ws_failing"
                    && w.state == RemoteRegistrationState::NotRegistered
                    && w.attempt >= 1
            });
            if healthy_ready && failing_recorded {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("timed out waiting for split workspace state");

    assert_eq!(
        handle.machine_presence("ws_healthy", "m_reg"),
        RemoteMachinePresence::Online
    );
    assert_eq!(
        handle.machine_presence("ws_failing", "m_reg"),
        RemoteMachinePresence::Offline,
        "failed machine registration must never show local machine as Online"
    );
    assert!(
        coord.workspace_link_for("ws_failing").is_some(),
        "degraded workspace link must stay live for independently authorized streams/Today sync"
    );
    let posts = st.presence_posts.lock().clone();
    assert!(
        posts.iter().any(|p| p.contains("ws_healthy")),
        "sibling ws_healthy must still post presence: {posts:?}"
    );
    assert!(
        !posts.iter().any(|p| p.contains("ws_failing")),
        "unregistered ws_failing must never post online presence: {posts:?}"
    );
    let regs = sync_port.registered_machines.lock().clone();
    assert!(regs.iter().any(|(w, m)| w == "ws_healthy" && m == "m_reg"));
    assert!(
        !regs.iter().any(|(w, _)| w == "ws_failing"),
        "unregistered ws_failing must not publish machine record in Meta: {regs:?}"
    );

    let diag_degraded = handle.cloud_diagnostics().unwrap();
    assert!(diag_degraded.backend_reachable);
    assert_eq!(diag_degraded.connection_state, "degraded");
    let ws_fail_diag = diag_degraded
        .workspaces
        .iter()
        .find(|w| w.workspace_id == "ws_failing")
        .unwrap();
    assert!(!ws_fail_diag.online);
    assert!(ws_fail_diag.recoverable);
    assert_eq!(
        ws_fail_diag.error_code.as_deref(),
        Some("machine_not_registered")
    );

    // Clear the backend Server Error for ws_failing and wake registration retry.
    st.upsert_server_error_workspaces
        .lock()
        .remove("ws_failing");
    assert!(handle.trigger_cloud_recheck());

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let diag = handle.cloud_diagnostics().unwrap();
            if diag.connection_state == "connected"
                && diag
                    .workspaces
                    .iter()
                    .all(|w| w.state == RemoteRegistrationState::Registered && w.online)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("timed out waiting for ws_failing recovery");

    assert_eq!(
        handle.machine_presence("ws_failing", "m_reg"),
        RemoteMachinePresence::Online
    );
    assert!(
        st.registered
            .lock()
            .contains(&("ws_failing".to_string(), "m_reg".to_string()))
    );
    handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_workspace_upsert_500_unregistered_still_syncs_today_and_recovers() {
    let st = Arc::new(FakeCloudState::default());
    *st.user_id.lock() = "u_reg".to_string();
    st.valid_tokens.lock().insert("tok_single".to_string());
    *st.workspaces.lock() = vec!["ws_single".to_string()];
    st.upsert_server_error_workspaces
        .lock()
        .insert("ws_single".to_string());
    st.today_payloads.lock().insert(
        "ws_single:td:u_reg:2026-12-15".to_string(),
        vec![9_u8, 8, 7],
    );
    let base_url = spawn_fake_cloud(Arc::clone(&st)).await;

    let tmp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let (coord, handle) = make_coordinator(
        &base_url,
        tmp.path(),
        "tok_single",
        &["ws_single"],
        Arc::clone(&sync_port),
    );

    assert!(
        coord
            .try_bootstrap_workspace_once("ws_single")
            .await
            .expect("single workspace degraded mode should succeed"),
        "expected degraded bootstrap for ws_single"
    );
    assert!(
        coord.workspace_link_for("ws_single").is_some(),
        "WorkspaceCloudLink must remain live for Today/CRDT sync even on upsert 500"
    );
    assert_eq!(
        handle.machine_presence("ws_single", "m_reg"),
        RemoteMachinePresence::Offline,
        "unregistered workspace must never advertise Online presence"
    );
    assert!(
        st.presence_posts.lock().is_empty(),
        "unregistered workspace must not POST online machine presence"
    );
    assert!(
        sync_port.registered_machines.lock().is_empty(),
        "unregistered workspace must not publish machine registration to Meta"
    );

    let diag = handle.cloud_diagnostics().unwrap();
    assert_eq!(diag.connection_state, "machine_not_registered");
    assert_eq!(
        diag.workspaces[0].state,
        RemoteRegistrationState::NotRegistered
    );
    assert!(!diag.workspaces[0].online);
    assert!(diag.workspaces[0].recoverable);

    // Independently authorized Today sync continues working on the degraded link.
    let today_handle = Arc::clone(&handle);
    tokio::task::spawn_blocking(move || {
        today_handle.authorize_today_write("ws_single").unwrap();
        today_handle
            .refresh_today_doc("ws_single", "today-u_reg-2026-12-15")
            .unwrap();
        today_handle
            .flush_today_doc("ws_single", "today-u_reg-2026-12-15")
            .unwrap();
    })
    .await
    .unwrap();

    assert!(
        st.ds_gets
            .lock()
            .iter()
            .any(|p| p.contains("ws_single:td:u_reg:2026-12-15")),
        "expected Today GET stream sync during degraded registration: {:?}",
        *st.ds_gets.lock()
    );
    assert!(
        st.ds_posts
            .lock()
            .iter()
            .any(|p| p.contains("ws_single:td:u_reg:2026-12-15")),
        "expected Today POST stream flush during degraded registration: {:?}",
        *st.ds_posts.lock()
    );
    assert!(
        sync_port
            .imported_rooms
            .lock()
            .iter()
            .any(|(ws, r)| ws == "ws_single" && r.contains("today-u_reg-2026-12-15")),
        "expected Today CRDT import while unregistered"
    );
    assert!(
        st.presence_posts.lock().is_empty(),
        "Today sync must not trigger machine presence POST while unregistered"
    );

    // Clear 500 and wake background retry -> workspace recovers to Registered + Online.
    st.upsert_server_error_workspaces.lock().remove("ws_single");
    assert!(handle.trigger_cloud_recheck());
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d = handle.cloud_diagnostics().unwrap();
            if d.connection_state == "connected"
                && d.workspaces[0].state == RemoteRegistrationState::Registered
                && d.workspaces[0].online
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("timed out waiting for single workspace recovery");

    assert_eq!(
        handle.machine_presence("ws_single", "m_reg"),
        RemoteMachinePresence::Online
    );
    assert!(
        sync_port
            .registered_machines
            .lock()
            .iter()
            .any(|(ws, mid)| ws == "ws_single" && mid == "m_reg")
    );
    handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn registered_workspace_tolerates_transient_500_when_can_use_allowed_revokes_on_403_and_recovers()
 {
    let st = Arc::new(FakeCloudState::default());
    *st.user_id.lock() = "u_reg".to_string();
    st.valid_tokens.lock().insert("tok_temp".to_string());
    *st.workspaces.lock() = vec!["ws_live".to_string(), "ws_sibling".to_string()];
    // ws_live is ALREADY registered in the cloud, even though upsert returns transient 500.
    st.registered
        .lock()
        .insert(("ws_live".to_string(), "m_reg".to_string()));
    st.upsert_server_error_workspaces
        .lock()
        .insert("ws_live".to_string());
    let base_url = spawn_fake_cloud(Arc::clone(&st)).await;

    let tmp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let (coord, handle) = make_coordinator(
        &base_url,
        tmp.path(),
        "tok_temp",
        &["ws_live", "ws_sibling"],
        Arc::clone(&sync_port),
    );

    // 1. Bootstrap with upsert 500 + canUse Allowed -> MUST stay Registered & Online (no false offline).
    assert!(
        coord
            .try_bootstrap_workspace_once("ws_sibling")
            .await
            .unwrap()
    );
    assert!(coord.try_bootstrap_workspace_once("ws_live").await.unwrap());

    assert_eq!(
        handle.machine_presence("ws_live", "m_reg"),
        RemoteMachinePresence::Online,
        "already-registered machine must not go false-offline when canUse explicitly returns Allowed"
    );
    let diag = handle.cloud_diagnostics().unwrap();
    assert_eq!(diag.connection_state, "connected");
    assert!(diag.workspaces.iter().all(|w| w.online));

    // 2. Switch ws_live upsert from transient 500 to terminal 403 Forbidden and wake background retry.
    st.upsert_server_error_workspaces.lock().remove("ws_live");
    st.upsert_forbidden_workspaces
        .lock()
        .insert("ws_live".to_string());
    assert!(handle.trigger_cloud_recheck());

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d = handle.cloud_diagnostics().unwrap();
            if d.workspaces.iter().any(|w| {
                w.workspace_id == "ws_live"
                    && w.state == RemoteRegistrationState::AuthRejected
                    && !w.online
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("timed out waiting for 403 revocation on ws_live");

    assert!(
        coord.workspace_link_for("ws_live").is_none(),
        "403 revocation must tear down ws_live link immediately"
    );
    assert_eq!(
        handle.machine_presence("ws_live", "m_reg"),
        RemoteMachinePresence::Offline
    );
    assert!(
        coord.workspace_link_for("ws_sibling").is_some(),
        "sibling workspace must remain connected when ws_live fails 403"
    );
    assert_eq!(
        handle.machine_presence("ws_sibling", "m_reg"),
        RemoteMachinePresence::Online
    );

    // 3. Recover permissions for ws_live and re-bootstrap via catalog refresh.
    st.upsert_forbidden_workspaces.lock().remove("ws_live");
    let mut consec_unauth = 0_u32;
    let step = coord.refresh_catalog_once(&mut consec_unauth).await;
    assert!(matches!(
        step,
        crate::cloud_bridge::auth_reload::CatalogRefreshStep::Ok
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d = handle.cloud_diagnostics().unwrap();
            if d.connection_state == "connected"
                && d.workspaces
                    .iter()
                    .all(|w| w.state == RemoteRegistrationState::Registered && w.online)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("timed out waiting for ws_live recovery after 403 cleared");

    assert_eq!(
        handle.machine_presence("ws_live", "m_reg"),
        RemoteMachinePresence::Online
    );
    handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn diagnostics_distinguish_network_unreachable_from_machine_not_registered() {
    // Bind and immediately drop a TCP port so connections refuse immediately (network unreachable).
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);
    let dead_url = format!("http://{dead_addr}");

    let tmp_offline = tempfile::tempdir().unwrap();
    let (_coord_off, handle_off) = make_coordinator(
        &dead_url,
        tmp_offline.path(),
        "tok_off",
        &["ws_offline"],
        Arc::new(TrackingSyncPort::default()),
    );
    let err_net = _coord_off
        .try_bootstrap_workspace_once("ws_offline")
        .await
        .unwrap_err();
    assert_eq!(err_net.kind, lody_ports::PortErrorKind::Unavailable);
    assert!(_coord_off.workspace_link_for("ws_offline").is_none());
    let diag_off = handle_off.cloud_diagnostics().unwrap();
    assert!(!diag_off.backend_reachable);
    assert_eq!(diag_off.connection_state, "network_unreachable");
    let ws_off = &diag_off.workspaces[0];
    assert_eq!(ws_off.state, RemoteRegistrationState::NetworkUnreachable);
    assert_eq!(
        ws_off.error_code.as_deref(),
        Some("backend_network_unreachable")
    );
    handle_off.shutdown();

    // Now test reachable backend whose upsertMachineRegistrationFromCliToken returns Server Error.
    let st = Arc::new(FakeCloudState::default());
    *st.user_id.lock() = "u_reg".to_string();
    st.valid_tokens.lock().insert("tok_unreg".to_string());
    st.upsert_server_error_workspaces
        .lock()
        .insert("ws_only_unreg".to_string());
    let live_url = spawn_fake_cloud(Arc::clone(&st)).await;

    let tmp_unreg = tempfile::tempdir().unwrap();
    let (coord_unreg, handle_unreg) = make_coordinator(
        &live_url,
        tmp_unreg.path(),
        "tok_unreg",
        &["ws_only_unreg"],
        Arc::new(TrackingSyncPort::default()),
    );
    assert!(
        coord_unreg
            .try_bootstrap_workspace_once("ws_only_unreg")
            .await
            .expect("degraded link setup should succeed despite upsert 500")
    );
    assert!(coord_unreg.workspace_link_for("ws_only_unreg").is_some());
    assert_eq!(
        handle_unreg.machine_presence("ws_only_unreg", "m_reg"),
        RemoteMachinePresence::Offline
    );
    let diag_unreg = handle_unreg.cloud_diagnostics().unwrap();
    assert!(diag_unreg.backend_reachable);
    assert_eq!(diag_unreg.connection_state, "machine_not_registered");
    let ws_unreg = &diag_unreg.workspaces[0];
    assert_eq!(ws_unreg.state, RemoteRegistrationState::NotRegistered);
    assert!(!ws_unreg.online);
    assert_eq!(
        ws_unreg.error_code.as_deref(),
        Some("machine_not_registered")
    );
    handle_unreg.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn standalone_pairing_exchange_and_preflight_preserve_machine_id_and_secrets() {
    let st = Arc::new(FakeCloudState::default());
    *st.user_id.lock() = "u_pair".to_string();
    st.pairing_tokens.lock().insert(
        "lody_pair_one_time_secret".to_string(),
        "lody_api_key_exchanged_secret".to_string(),
    );
    st.valid_tokens
        .lock()
        .insert("lody_api_key_exchanged_secret".to_string());
    let base_url = spawn_fake_cloud(Arc::clone(&st)).await;

    let tmp = tempfile::tempdir().unwrap();
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(base_url.clone()),
        auth_site_url: Some(base_url.clone()),
        server_url: Some(base_url.clone()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let endpoints = resolve_cloud_auth_endpoints(
        tmp.path(),
        &env,
        None,
        BackendNetworkPolicy::default(),
        BackendNetworkPolicy::default(),
    )
    .unwrap();
    let clock = VirtualClock::new(1_760_000_000_000);

    let ep = endpoints.clone();
    let st_exchange = Arc::clone(&st);
    let outcome = tokio::task::spawn_blocking(move || {
        login_with_credential_blocking(
            &ep,
            "lody_pair_one_time_secret",
            "own-machine-id-999",
            "MyCustomHost",
            &clock,
        )
    })
    .await
    .unwrap()
    .expect("pairing exchange + validate succeeds");

    assert_eq!(outcome.auth_method, "machine_pairing");
    assert_eq!(outcome.user_id, "u_pair");
    assert_eq!(outcome.machine_id, "own-machine-id-999");

    let reqs = st_exchange.exchange_requests.lock().clone();
    assert_eq!(reqs.len(), 1);
    assert_eq!(reqs[0]["machineId"], "own-machine-id-999");
    assert_eq!(reqs[0]["machineName"], "MyCustomHost");

    let creds_raw = std::fs::read_to_string(tmp.path().join("credentials.json")).unwrap();
    let creds_json: Value = serde_json::from_str(&creds_raw).unwrap();
    assert_eq!(creds_json["version"], 3);
    assert_eq!(creds_json["token"], "lody_api_key_exchanged_secret");
    assert_eq!(creds_json["machine"]["machineId"], "own-machine-id-999");

    // Transient backend outage during preflight MUST NOT wipe credentials or block startup.
    st.validate_unavailable.store(true, Ordering::SeqCst);
    let ep2 = endpoints.clone();
    let preflight_unavailable =
        tokio::task::spawn_blocking(move || check_daemon_start_auth_preflight(&ep2))
            .await
            .unwrap();
    assert!(matches!(
        preflight_unavailable,
        DaemonStartAuthPreflight::DegradedUnreachable { error_code, .. }
            if error_code == ErrorCode::UpstreamUnavailable
    ));
    assert!(tmp.path().join("credentials.json").exists());

    // Explicit credential rejection MUST return Rejected.
    st.validate_unavailable.store(false, Ordering::SeqCst);
    st.valid_tokens
        .lock()
        .remove("lody_api_key_exchanged_secret");
    let ep_rej = endpoints.clone();
    let preflight_rejected =
        tokio::task::spawn_blocking(move || check_daemon_start_auth_preflight(&ep_rej))
            .await
            .unwrap();
    assert!(matches!(
        preflight_rejected,
        DaemonStartAuthPreflight::Rejected {
            reason: "credentials_rejected",
            ..
        }
    ));

    // Recover -> Proceed.
    st.valid_tokens
        .lock()
        .insert("lody_api_key_exchanged_secret".to_string());
    let ep3 = endpoints.clone();
    let preflight_ok = tokio::task::spawn_blocking(move || check_daemon_start_auth_preflight(&ep3))
        .await
        .unwrap();
    assert_eq!(
        preflight_ok,
        DaemonStartAuthPreflight::Proceed {
            has_credentials: true,
            user_id: Some("u_pair".to_string()),
        }
    );

    // Invalid pairing token must fail Unauthorized without leaking secret token.
    let ep4 = endpoints;
    let err = tokio::task::spawn_blocking(move || {
        let clock = VirtualClock::new(1_760_000_000_000);
        login_with_credential_blocking(
            &ep4,
            "lody_pair_reused_secret",
            "own-machine-id-999",
            "MyCustomHost",
            &clock,
        )
    })
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err.kind, lody_ports::PortErrorKind::Unauthorized);
    assert!(
        !err.message.contains("lody_pair_reused_secret"),
        "error message leaked pairing secret: {}",
        err.message
    );
}
