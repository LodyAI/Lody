#![expect(clippy::disallowed_methods, reason = "test helper task")]
use crate::cloud_auth::{
    DaemonStartAuthPreflight, check_daemon_start_auth_preflight, login_with_credential_blocking,
    resolve_cloud_auth_endpoints,
};
use crate::cloud_bridge::{CloudCoordinator, CloudSessionRuntime, CloudSyncHandle};
use crate::cloud_config::{CloudCredentials, CloudEnvConfig, CloudSessionConfig};
use crate::convex_client::ConvexAsyncClient;
use crate::loro_streams::StreamsHttpClient;
use axum::body::Bytes;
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
    claims: Mutex<BTreeSet<String>>,
    registered_machines: Mutex<Vec<(String, String)>>,
    rooms: crate::fake_rooms::FakeRooms,
}

impl TrackingSyncPort {
    /// The Today document was fetched from and sent to the cloud.
    fn assert_today_synced(&self, workspace_id: &str, doc_id: &str) {
        let doc_id = doc_id.to_string();
        let today = (workspace_id.to_string(), DataPlaneRoom::Doc { doc_id });
        let log = self.rooms.log();
        assert!(log.pulled.contains(&today), "{:?}", log.pulled);
        assert!(log.pushed.contains(&today), "{:?}", log.pushed);
    }
}

impl DataPlaneSyncPort for TrackingSyncPort {
    fn read_session_meta_entry(
        &self,
        _: &WorkspaceId,
        sid: &str,
    ) -> PortResult<Option<lody_ports::LoroMetaSessionInfo>> {
        Ok(Some(
            serde_json::from_value(
                json!({"sessionId":sid,"machineId":if sid=="author"{"source"}else{"m_reg"},
          "ownerUserId":"u_reg","cliType":"test","agentType":"test","isArchived":false}),
            )
            .unwrap(),
        ))
    }
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        unreachable!("the engine moves the data")
    }

    fn import_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        unreachable!("the engine moves the data")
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

    fn roost_is_plaintext_sync_allowed(&self, _workspace_id: &WorkspaceId) -> PortResult<bool> {
        Ok(true)
    }

    fn control_machine_agents(
        &self,
        _workspace_id: &WorkspaceId,
        _operation: Value,
    ) -> PortResult<Value> {
        if _operation["action"] == "_claim_provider_request" {
            return Ok(json!(
                self.claims
                    .lock()
                    .insert(_operation["id"].as_str().unwrap().into())
            ));
        }
        Ok(json!({ "ok": true, "agents": [] }))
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
    proofs: Mutex<BTreeMap<String, String>>,
    user_id: Mutex<String>,
    valid_tokens: Mutex<BTreeSet<String>>,
    pairing_tokens: Mutex<BTreeMap<String, String>>,
    workspaces: Mutex<Vec<String>>,
    /// Workspaces whose `upsertMachineRegistrationFromCliToken` currently returns HTTP 500 `Server Error`.
    upsert_server_error_workspaces: Mutex<BTreeSet<String>>,
    /// Workspaces whose `upsertMachineRegistrationFromCliToken` currently returns HTTP 403 `Forbidden`.
    upsert_forbidden_workspaces: Mutex<BTreeSet<String>>,
    /// Workspaces whose `/api/loro-streams/token` returns HTTP 500 `Server Error`.
    streams_token_error_workspaces: Mutex<BTreeSet<String>>,
    /// Override `expiresInSecs` for `/api/loro-streams/token` when set.
    streams_token_expires_in_secs: Mutex<Option<u64>>,
    /// Workspaces whose `?ephemeral=presence` POST returns HTTP 500 `Server Error`.
    presence_error_workspaces: Mutex<BTreeSet<String>>,
    /// Registered `(workspace_id, machine_id)` pairs stored in the fake backend.
    registered: Mutex<BTreeSet<(String, String)>>,
    presence_attempts: Mutex<Vec<String>>,
    presence_posts: Mutex<Vec<String>>,
    pending_rpc_requests: Mutex<BTreeMap<String, Vec<u8>>>,
    rpc_responses: Mutex<Vec<Value>>,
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
        assert!(
            body.get("format").is_none(),
            "site validateCliToken must match TS payload without 'format': {body}"
        );
        if st.validate_unavailable.load(Ordering::SeqCst) {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "Server unavailable" })),
            )
                .into_response();
        }
        if st.valid_tokens.lock().contains(tok) {
            let uid = st.user_id.lock().clone();
            return Json(json!({
                "valid": true,
                "userId": uid,
                "user": { "id": uid, "email": "dev@lody.test", "name": "Dev" }
            }))
            .into_response();
        }
        return Json(json!({
            "valid": false,
            "reason": "invalid_token"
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
    if st.streams_token_error_workspaces.lock().contains(ws) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "streams token error" })),
        )
            .into_response();
    }
    let expires_in = st.streams_token_expires_in_secs.lock().unwrap_or(300);
    Json(json!({
        "token": format!("streams_tok_{ws}"),
        "gatewayBaseUrl": format!("http://{host}"),
        "expiresIn": expires_in
    }))
    .into_response()
}

async fn fake_ds_get(
    State(st): State<Arc<FakeCloudState>>,
    AxumPath(tail): AxumPath<String>,
    RawQuery(query): RawQuery,
) -> Response {
    if tail.contains("rpc:req") {
        let matched_key = st
            .pending_rpc_requests
            .lock()
            .keys()
            .find(|k| tail.contains(k.as_str()))
            .cloned();
        if let Some(key) = matched_key
            && let Some(rpc_bytes) = st.pending_rpc_requests.lock().remove(&key)
        {
            return (
                StatusCode::OK,
                [("stream-next-offset", "1"), ("stream-up-to-date", "true")],
                rpc_bytes,
            )
                .into_response();
        }
        if query
            .as_deref()
            .is_some_and(|q| q.contains("live=long-poll"))
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
            return (
                StatusCode::NO_CONTENT,
                [("stream-next-offset", "1")],
                Vec::<u8>::new(),
            )
                .into_response();
        }
    }
    (
        StatusCode::OK,
        [("stream-next-offset", "1"), ("stream-up-to-date", "true")],
        Vec::<u8>::new(),
    )
        .into_response()
}

async fn fake_ds_put() -> Response {
    (StatusCode::CREATED, Vec::<u8>::new()).into_response()
}

async fn fake_ds_post(
    State(st): State<Arc<FakeCloudState>>,
    AxumPath(tail): AxumPath<String>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    if query
        .as_deref()
        .is_some_and(|q| q.contains("ephemeral=presence"))
    {
        st.presence_attempts.lock().push(tail.clone());
        if st
            .presence_error_workspaces
            .lock()
            .iter()
            .any(|ws| tail.contains(ws.as_str()))
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                b"presence Server Error".to_vec(),
            )
                .into_response();
        }
        st.presence_posts.lock().push(tail);
    } else {
        if tail.contains("rpc:res")
            && let Ok(val) = serde_json::from_slice::<Value>(&body)
        {
            st.rpc_responses.lock().push(val);
        }
    }
    (StatusCode::NO_CONTENT, Vec::<u8>::new()).into_response()
}

async fn spawn_fake_cloud(state: Arc<FakeCloudState>) -> String {
    let app = Router::new()
        .route(
            "/api/session-history/verify-edit",
            post(
                |State(st): State<Arc<FakeCloudState>>, Json(body): Json<Value>| async move {
                    let allowed = st
                        .proofs
                        .lock()
                        .get(body["requestToken"].as_str().unwrap())
                        .is_some_and(|digest| body["intentDigest"] == *digest)
                        && body["sessionOwnerUserId"] == "u_reg"
                        && body["rootSessionId"] == "target";
                    Json(json!({"allowed":allowed,"expiresAt":1_760_000_060_000u64}))
                },
            ),
        )
        .route("/api/query", post(fake_query))
        .route("/api/mutation", post(fake_mutation))
        .route(
            "/api/cli/machine-pairing/exchange",
            post(fake_pairing_exchange),
        )
        .route("/api/loro-streams/token", post(fake_streams_token))
        .route(
            "/ds/{*tail}",
            get(fake_ds_get).put(fake_ds_put).post(fake_ds_post),
        )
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
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    make_coordinator_with_clock(base_url, data_dir, token, workspaces, sync_port, clock)
}

fn make_coordinator_with_clock(
    base_url: &str,
    data_dir: &Path,
    token: &str,
    workspaces: &[&str],
    sync_port: Arc<TrackingSyncPort>,
    clock: Arc<VirtualClock>,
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
    let rooms = sync_port.rooms.clone();
    let clock: Arc<dyn ClockPort> = clock;
    let root_cancel = CancellationToken::new();
    let coord = Arc::new(CloudCoordinator {
        cloud_user_id: Mutex::new("u_reg".to_string()),
        known_cloud_workspaces: Mutex::new(
            workspaces
                .iter()
                .map(|ws| ((*ws).to_string(), "owner".to_string()))
                .collect(),
        ),
        ..CloudCoordinator::new(
            RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: Some(Arc::new(|_, uid, method, params| {
                    Ok(json!([uid, method, params]))
                })),
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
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
            CloudSessionRuntime::new(convex, cfg, Some(env), None, data_dir.to_path_buf()),
            streams,
            Arc::new(rooms),
            root_cancel.clone(),
        )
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
    let g_healthy = coord
        .reserve_workspace_bootstrap("ws_healthy")
        .expect("reserve ws_healthy");
    let c1 = Arc::clone(&coord);
    tokio::spawn(async move { c1.bootstrap_workspace_reserved(g_healthy).await });
    let g_failing = coord
        .reserve_workspace_bootstrap("ws_failing")
        .expect("reserve ws_failing");
    let c2 = Arc::clone(&coord);
    tokio::spawn(async move { c2.bootstrap_workspace_reserved(g_failing).await });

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

    sync_port.assert_today_synced("ws_single", "today-u_reg-2026-12-15");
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn presence_initial_failure_degraded_retry_recovery_and_sustained_failure_preserve_link_rpc_and_today()
 {
    let st = Arc::new(FakeCloudState::default());
    *st.user_id.lock() = "u_reg".to_string();
    st.valid_tokens.lock().insert("tok_pres".to_string());
    *st.workspaces.lock() = vec!["ws_pres".to_string()];
    st.presence_error_workspaces
        .lock()
        .insert("ws_pres".to_string());
    let base_url = spawn_fake_cloud(Arc::clone(&st)).await;

    let tmp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let (coord, handle) = make_coordinator(
        &base_url,
        tmp.path(),
        "tok_pres",
        &["ws_pres"],
        Arc::clone(&sync_port),
    );

    // 1. Registration succeeds, while initial presence POST returns 500 -> must NOT report online!
    assert!(coord.try_bootstrap_workspace_once("ws_pres").await.unwrap());
    let diag_initial = handle.cloud_diagnostics().unwrap();
    assert!(diag_initial.backend_reachable);
    assert_eq!(diag_initial.connection_state, "degraded");
    let ws_initial = &diag_initial.workspaces[0];
    assert_eq!(ws_initial.state, RemoteRegistrationState::Registered);
    assert!(
        !ws_initial.online,
        "initial presence POST failure must never report online"
    );
    assert!(ws_initial.recoverable);
    assert!(ws_initial.attempt >= 1);
    assert_eq!(
        ws_initial.error_code.as_deref(),
        Some("presence_publish_failed")
    );
    assert_eq!(
        handle.machine_presence("ws_pres", "m_reg"),
        RemoteMachinePresence::Offline
    );
    assert!(
        coord.workspace_link_for("ws_pres").is_some(),
        "transient presence POST failure must preserve active workspace link"
    );
    assert!(
        sync_port
            .registered_machines
            .lock()
            .iter()
            .any(|(ws, mid)| ws == "ws_pres" && mid == "m_reg"),
        "Meta local machine registration must still succeed"
    );

    // 2. Sustained failure: wait for automatic background heartbeat retry >= 2 failures while
    //    Today sync and authorized inbound machine RPC remain operational.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d = handle.cloud_diagnostics().unwrap();
            if d.connection_state == "degraded"
                && d.workspaces[0].attempt >= 2
                && !d.workspaces[0].online
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("expected sustained heartbeat retry attempts while degraded");

    let today_handle = Arc::clone(&handle);
    tokio::task::spawn_blocking(move || {
        today_handle.authorize_today_write("ws_pres").unwrap();
        today_handle
            .refresh_today_doc("ws_pres", "today-u_reg-2026-12-16")
            .unwrap();
        today_handle
            .flush_today_doc("ws_pres", "today-u_reg-2026-12-16")
            .unwrap();
    })
    .await
    .unwrap();
    sync_port.assert_today_synced("ws_pres", "today-u_reg-2026-12-16");

    let rpc_req = serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "rpcVersion": "1",
        "id": "rpc-pres-1",
        "method": "machine/status",
        "workspaceId": "ws_pres",
        "machineId": "m_reg",
        "expiresAt": 1_760_000_060_000_u64,
        "replyTo": "ws_pres:rpc:res"
    }))
    .unwrap();
    st.pending_rpc_requests
        .lock()
        .insert("ws_pres:rpc:req:m_reg".to_string(), rpc_req);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if st
                .rpc_responses
                .lock()
                .iter()
                .any(|v| v["id"] == "rpc-pres-1" && v.get("result").is_some())
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("authorized inbound RPC must still execute while presence heartbeat is degraded");

    // 3. Clear presence error without manual re-login -> automatic heartbeat recovery turns online.
    st.presence_error_workspaces.lock().remove("ws_pres");
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d = handle.cloud_diagnostics().unwrap();
            if d.connection_state == "connected"
                && d.workspaces[0].state == RemoteRegistrationState::Registered
                && d.workspaces[0].online
                && d.workspaces[0].attempt == 0
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("subsequent heartbeat recovery should transition workspace online");

    assert_eq!(
        handle.machine_presence("ws_pres", "m_reg"),
        RemoteMachinePresence::Online
    );
    assert!(
        st.presence_posts
            .lock()
            .iter()
            .any(|p| p.contains("ws_pres"))
    );

    // 4. Subsequent sustained heartbeat failures after already online -> transition back to degraded
    //    without tearing down the link, then recover cleanly again.
    st.presence_error_workspaces
        .lock()
        .insert("ws_pres".to_string());
    assert!(handle.trigger_cloud_recheck());
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d = handle.cloud_diagnostics().unwrap();
            if d.connection_state == "degraded"
                && !d.workspaces[0].online
                && d.workspaces[0].attempt >= 2
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("continuous heartbeat failures after being online must mark degraded");
    assert!(coord.workspace_link_for("ws_pres").is_some());

    st.presence_error_workspaces.lock().remove("ws_pres");
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let d = handle.cloud_diagnostics().unwrap();
            if d.connection_state == "connected" && d.workspaces[0].online {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("heartbeat recovery after degraded outage should return to connected");
    handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn presence_token_refresh_failure_marks_degraded_without_closing_link() {
    let st = Arc::new(FakeCloudState::default());
    *st.user_id.lock() = "u_reg".to_string();
    st.valid_tokens.lock().insert("tok_pres_ref".to_string());
    *st.workspaces.lock() = vec!["ws_ref".to_string()];
    // Keep bootstrap outside the proactive refresh window until the failure is armed.
    *st.streams_token_expires_in_secs.lock() = Some(3600);
    let base_url = spawn_fake_cloud(Arc::clone(&st)).await;

    let tmp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (coord, handle) = make_coordinator_with_clock(
        &base_url,
        tmp.path(),
        "tok_pres_ref",
        &["ws_ref"],
        Arc::clone(&sync_port),
        Arc::clone(&clock),
    );

    // Initial bootstrap succeeds, then token expires and refresh fails before presence publish.
    assert!(coord.try_bootstrap_workspace_once("ws_ref").await.unwrap());
    st.streams_token_error_workspaces
        .lock()
        .insert("ws_ref".to_string());
    clock.advance_ms(3_605_000);
    let link = coord.workspace_link_for("ws_ref").unwrap();
    coord.publish_machine_presence_once(&link).await;

    let diag = handle.cloud_diagnostics().unwrap();
    assert_eq!(
        diag.connection_state,
        "degraded",
        "expected degraded diag after refresh failure; snap={:?}, now={}, diag={diag:?}",
        link.auth.current(),
        clock.now_epoch_ms().as_u64()
    );
    assert_eq!(
        diag.workspaces[0].state,
        RemoteRegistrationState::Registered
    );
    assert!(!diag.workspaces[0].online);
    assert_eq!(
        diag.workspaces[0].error_code.as_deref(),
        Some("presence_publish_failed")
    );
    assert!(coord.workspace_link_for("ws_ref").is_some());

    // Once streams token refresh recovers and cooldown elapses, heartbeat publish promotes back to Online.
    st.streams_token_error_workspaces.lock().remove("ws_ref");
    clock.advance_ms(6_000);
    coord.publish_machine_presence_once(&link).await;
    let diag_ok = handle.cloud_diagnostics().unwrap();
    assert_eq!(diag_ok.connection_state, "connected");
    assert!(diag_ok.workspaces[0].online);
    handle.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dual_domain_site_auth_convex_registration_and_selfhost_compatibility() {
    use crate::cloud_auth::{derive_convex_site_url, validate_cli_token_blocking};

    assert_eq!(
        derive_convex_site_url("https://happy-otter-123.convex.cloud/sub"),
        "https://happy-otter-123.convex.site"
    );
    assert_eq!(
        derive_convex_site_url("https://self.example.com"),
        "https://self.example.com"
    );

    let env_derived = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some("https://happy-otter-123.convex.cloud".to_string()),
        auth_site_url: None,
        server_url: Some("https://api.lody.ai".to_string()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let tmp_ep = tempfile::tempdir().unwrap();
    let derived_ep = resolve_cloud_auth_endpoints(
        tmp_ep.path(),
        &env_derived,
        None,
        BackendNetworkPolicy::default(),
        BackendNetworkPolicy::default(),
    )
    .unwrap();
    assert_eq!(
        derived_ep.convex_url,
        "https://happy-otter-123.convex.cloud"
    );
    assert_eq!(derived_ep.site_url, "https://happy-otter-123.convex.site");

    // Separate Site (Next.js/auth/pairing/streams-token) and Convex (catalog/registration/canUse) servers.
    let valid_tokens: Arc<Mutex<BTreeSet<String>>> = Arc::new(Mutex::new(BTreeSet::new()));
    valid_tokens.lock().insert("lody_api_dual_site".to_string());
    let pairing_tokens: Arc<Mutex<BTreeMap<String, String>>> =
        Arc::new(Mutex::new(BTreeMap::new()));
    pairing_tokens.lock().insert(
        "lody_pair_dual_site".to_string(),
        "lody_api_dual_site".to_string(),
    );
    let site_requests: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let convex_requests: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    // Start Convex server first so Site can advertise Convex's /ds as gatewayBaseUrl (or its own).
    let cvx_valid = Arc::clone(&valid_tokens);
    let cvx_reqs = Arc::clone(&convex_requests);
    let cvx_registered: Arc<Mutex<BTreeSet<(String, String)>>> =
        Arc::new(Mutex::new(BTreeSet::new()));
    let cvx_reg_q = Arc::clone(&cvx_registered);
    let cvx_reg_m = Arc::clone(&cvx_registered);
    let cvx_reqs_m = Arc::clone(&convex_requests);
    let cvx_valid_m = Arc::clone(&valid_tokens);

    let convex_app = Router::new()
        .route(
            "/api/query",
            post(move |Json(body): Json<Value>| {
                let cvx_reqs = Arc::clone(&cvx_reqs);
                let cvx_valid = Arc::clone(&cvx_valid);
                let cvx_reg_q = Arc::clone(&cvx_reg_q);
                async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("").to_string();
                    cvx_reqs.lock().push(path.clone());
                    if path == "deviceAuth:validateCliToken" {
                        // Exact production failure mode if Rust sends validateCliToken to Convex!
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({ "status": "error", "errorMessage": "Server Error" })),
                        )
                            .into_response();
                    }
                    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
                    let tok = args
                        .get("token")
                        .or_else(|| args.get("cliToken"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !cvx_valid.lock().contains(tok) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "status": "error" })))
                            .into_response();
                    }
                    match path.as_str() {
                        "deviceAuth:listMyWorkspacesForCliToken" => Json(json!({
                            "status": "success",
                            "value": {
                                "valid": true,
                                "userId": "u_dual_site",
                                "workspaces": [
                                    { "id": "ws_dual", "name": "Dual", "slug": "dual", "role": "owner" }
                                ]
                            }
                        }))
                        .into_response(),
                        "machines:canUseMachineFromCliToken" => {
                            let ws = args.get("workspaceId").and_then(Value::as_str).unwrap_or("").to_string();
                            let mid = args.get("machineId").and_then(Value::as_str).unwrap_or("").to_string();
                            let allowed = cvx_reg_q.lock().contains(&(ws, mid));
                            Json(json!({
                                "status": "success",
                                "value": if allowed { json!({ "allowed": true }) } else { json!({ "allowed": false, "reason": "machine_not_registered" }) }
                            }))
                            .into_response()
                        }
                        _ => (StatusCode::NOT_FOUND, "unexpected convex query").into_response(),
                    }
                }
            }),
        )
        .route(
            "/api/mutation",
            post(move |Json(body): Json<Value>| {
                let cvx_reqs = Arc::clone(&cvx_reqs_m);
                let cvx_valid = Arc::clone(&cvx_valid_m);
                let cvx_reg = Arc::clone(&cvx_reg_m);
                async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("").to_string();
                    cvx_reqs.lock().push(path.clone());
                    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
                    let tok = args.get("cliToken").and_then(Value::as_str).unwrap_or("");
                    if !cvx_valid.lock().contains(tok) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "status": "error" })))
                            .into_response();
                    }
                    if path == "machines:upsertMachineRegistrationFromCliToken" {
                        let ws = args.get("workspaceId").and_then(Value::as_str).unwrap_or("").to_string();
                        let mid = args.get("machineId").and_then(Value::as_str).unwrap_or("").to_string();
                        cvx_reg.lock().insert((ws, mid));
                        return Json(json!({
                            "status": "success",
                            "value": { "success": true, "existing": false, "sharedWithTeam": false }
                        }))
                        .into_response();
                    }
                    (StatusCode::NOT_FOUND, "unexpected convex mutation").into_response()
                }
            }),
        );
    let convex_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let convex_addr = convex_listener.local_addr().unwrap();
    tokio::spawn(async move {
        drop(axum::serve(convex_listener, convex_app).await);
    });
    let convex_url = format!("http://{convex_addr}");

    let site_valid_q = Arc::clone(&valid_tokens);
    let site_reqs_q = Arc::clone(&site_requests);
    let site_pair_tokens = Arc::clone(&pairing_tokens);
    let site_reqs_p = Arc::clone(&site_requests);
    let site_valid_s = Arc::clone(&valid_tokens);
    let site_reqs_s = Arc::clone(&site_requests);

    let site_app = Router::new()
        .route(
            "/api/cli/machine-pairing/exchange",
            post(move |Json(body): Json<Value>| {
                let reqs = Arc::clone(&site_reqs_p);
                let map = Arc::clone(&site_pair_tokens);
                async move {
                    reqs.lock().push("pairing_exchange".to_string());
                    let tok = body.get("token").and_then(Value::as_str).unwrap_or("");
                    if let Some(api_key) = map.lock().remove(tok) {
                        Json(json!({ "apiKey": api_key })).into_response()
                    } else {
                        (StatusCode::UNAUTHORIZED, Json(json!({ "error": "invalid" }))).into_response()
                    }
                }
            }),
        )
        .route(
            "/api/query",
            post(move |Json(body): Json<Value>| {
                let reqs = Arc::clone(&site_reqs_q);
                let valid = Arc::clone(&site_valid_q);
                async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("").to_string();
                    reqs.lock().push(path.clone());
                    if path != "deviceAuth:validateCliToken" {
                        return (StatusCode::NOT_FOUND, "workspace rpc must hit convex_url").into_response();
                    }
                    assert!(
                        body.get("format").is_none(),
                        "site validateCliToken must omit format: {body}"
                    );
                    let tok = body
                        .get("args")
                        .and_then(|a| a.get("token"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if valid.lock().contains(tok) {
                        // Top-level TS ValidateCliTokenResponseSchema shape (no `{ status, value }`).
                        Json(json!({
                            "valid": true,
                            "userId": "u_dual_site",
                            "user": { "id": "u_dual_site", "email": "dual@lody.test", "name": "Dual User" }
                        }))
                        .into_response()
                    } else {
                        Json(json!({ "valid": false, "reason": "revoked_at_site" })).into_response()
                    }
                }
            }),
        )
        .route(
            "/api/loro-streams/token",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let reqs = Arc::clone(&site_reqs_s);
                let valid = Arc::clone(&site_valid_s);
                async move {
                    reqs.lock().push("streams_token".to_string());
                    let bearer = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.strip_prefix("Bearer "))
                        .unwrap_or("");
                    if !valid.lock().contains(bearer) {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauth" })))
                            .into_response();
                    }
                    let host = headers
                        .get(axum::http::header::HOST)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("127.0.0.1");
                    let ws = body.get("workspaceId").and_then(Value::as_str).unwrap_or("");
                    Json(json!({
                        "token": format!("streams_tok_{ws}"),
                        "gatewayBaseUrl": format!("http://{host}"),
                        "expiresIn": 300
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/ds/{*tail}",
            get(|| async {
                (
                    StatusCode::OK,
                    [("stream-next-offset", "1"), ("stream-up-to-date", "true")],
                    Vec::<u8>::new(),
                )
            })
            .post(|| async { (StatusCode::NO_CONTENT, Vec::<u8>::new()) }),
        );
    let site_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site_addr = site_listener.local_addr().unwrap();
    tokio::spawn(async move {
        drop(axum::serve(site_listener, site_app).await);
    });
    let site_url = format!("http://{site_addr}");

    let dual_tmp = tempfile::tempdir().unwrap();
    let dual_env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(convex_url.clone()),
        auth_site_url: Some(site_url.clone()),
        server_url: Some(convex_url.clone()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let dual_endpoints = resolve_cloud_auth_endpoints(
        dual_tmp.path(),
        &dual_env,
        None,
        BackendNetworkPolicy::default(),
        BackendNetworkPolicy::default(),
    )
    .unwrap();
    assert_eq!(dual_endpoints.site_url, site_url);
    assert_eq!(dual_endpoints.convex_url, convex_url);

    let clock = VirtualClock::new(1_760_000_000_000);
    let ep_login = dual_endpoints.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        login_with_credential_blocking(
            &ep_login,
            "lody_pair_dual_site",
            "m-dual-1",
            "DualHost",
            &clock,
        )
    })
    .await
    .unwrap()
    .expect("dual-domain pairing + validateCliToken should succeed");
    assert_eq!(outcome.user_id, "u_dual_site");
    assert_eq!(outcome.email.as_deref(), Some("dual@lody.test"));
    assert_eq!(outcome.name.as_deref(), Some("Dual User"));

    let creds_raw = std::fs::read_to_string(dual_tmp.path().join("credentials.json")).unwrap();
    let creds: Value = serde_json::from_str(&creds_raw).unwrap();
    assert_eq!(creds["user"]["id"], "u_dual_site");
    assert_eq!(creds["user"]["email"], "dual@lody.test");
    assert_eq!(creds["user"]["name"], "Dual User");
    assert_eq!(creds["machine"]["machineId"], "m-dual-1");
    assert_eq!(creds["machine"]["machineName"], "DualHost");

    let session_cfg = CloudSessionConfig::resolve(&dual_env, dual_tmp.path()).unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let convex_client = Arc::new(ConvexAsyncClient::new(session_cfg.clone()).unwrap());
    let streams = StreamsHttpClient::new(&session_cfg.network).unwrap();
    let clock_arc: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (coord, handle) = {
        let root_cancel = CancellationToken::new();
        let coord = Arc::new(CloudCoordinator {
            cloud_user_id: Mutex::new("u_dual_site".to_string()),
            known_cloud_workspaces: Mutex::new(BTreeMap::from([(
                "ws_dual".to_string(),
                "owner".to_string(),
            )])),
            ..CloudCoordinator::new(
                RemoteSyncContext {
                    host_type: lody_ports::MachineHostType::User,
                    session_control: None,
                    on_workspace_access_revoked: None,
                    preview_control: None,
                    provider_check: None,
                    code_collab_rpc: None,
                    code_collab_streams_auth: None,
                    data_dir: dual_tmp.path().to_path_buf(),
                    machine_id: "m-dual-1".to_string(),
                    default_machine_name: "DualHost".to_string(),
                    cli_version: "0.1.0-test".to_string(),
                    os: "macos".to_string(),
                    bootstrap: RemoteCatalogBootstrap {
                        user_id: "u_dual_site".to_string(),
                        machine_name: Some("DualHost".to_string()),
                        workspaces: vec![RemoteCatalogWorkspace {
                            workspace_id: "ws_dual".to_string(),
                            name: "Dual".to_string(),
                            slug: "dual".to_string(),
                            role: "owner".to_string(),
                        }],
                    },
                    sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
                    local_push_sink: Arc::new(NoopPushSink),
                    room_changed_notifier: Arc::new(|_, _| {}),
                    machine_monitor_sampler: None,
                    clock: Arc::clone(&clock_arc),
                    ids: Arc::new(SequentialIdGenerator::new(1)),
                },
                CloudSessionRuntime::new(
                    convex_client,
                    session_cfg,
                    Some(dual_env.clone()),
                    None,
                    dual_tmp.path().to_path_buf(),
                ),
                streams,
                Arc::new(crate::fake_rooms::FakeRooms::default()),
                root_cancel.clone(),
            )
        });
        let handle = Arc::new(CloudSyncHandle {
            coordinator: Arc::clone(&coord),
            root_cancel,
            rt: tokio::runtime::Handle::current(),
        });
        (coord, handle)
    };
    assert!(coord.try_bootstrap_workspace_once("ws_dual").await.unwrap());
    let diag = handle.cloud_diagnostics().unwrap();
    assert_eq!(diag.connection_state, "connected");
    assert!(diag.workspaces[0].online);
    assert!(
        site_requests
            .lock()
            .iter()
            .any(|r| r == "deviceAuth:validateCliToken")
    );
    assert!(site_requests.lock().iter().any(|r| r == "pairing_exchange"));
    assert!(site_requests.lock().iter().any(|r| r == "streams_token"));
    assert!(
        !convex_requests
            .lock()
            .iter()
            .any(|r| r == "deviceAuth:validateCliToken")
    );
    assert!(
        convex_requests
            .lock()
            .iter()
            .any(|r| r == "machines:upsertMachineRegistrationFromCliToken")
    );
    handle.shutdown();

    // Verify self-hosted envelope compatibility (`{ status: "success", value: { valid, user, userId } }`)
    // plus clear rejection diagnostics when site rejects token.
    let self_app = Router::new().route(
        "/api/query",
        post(|Json(body): Json<Value>| async move {
            let tok = body
                .pointer("/args/token")
                .and_then(Value::as_str)
                .unwrap_or("");
            if tok == "tok_self_env" {
                Json(json!({
                    "status": "success",
                    "value": {
                        "valid": true,
                        "userId": "u_self",
                        "user": { "id": "u_self", "email": "self@lody.test", "name": "Self" }
                    }
                }))
            } else {
                Json(json!({ "valid": false, "reason": "selfhost_token_expired" }))
            }
        }),
    );
    let self_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let self_url = format!("http://{}", self_listener.local_addr().unwrap());
    tokio::spawn(async move {
        drop(axum::serve(self_listener, self_app).await);
    });
    let self_ep = crate::cloud_auth::CloudAuthEndpoints {
        site_url: self_url.clone(),
        convex_url: self_url,
        network: BackendNetworkPolicy::default(),
        effective_data_dir: dual_tmp.path().to_path_buf(),
        has_isolated_backend_profile: true,
        server_profile: None,
    };
    let ep_ok = self_ep.clone();
    let self_ok =
        tokio::task::spawn_blocking(move || validate_cli_token_blocking(&ep_ok, "tok_self_env"))
            .await
            .unwrap();
    assert!(matches!(
        self_ok,
        crate::cloud_auth::ValidateCliTokenOutcome::Valid { ref user_id, .. } if user_id == "u_self"
    ));
    let ep_bad = self_ep;
    let self_bad =
        tokio::task::spawn_blocking(move || validate_cli_token_blocking(&ep_bad, "tok_bad"))
            .await
            .unwrap();
    assert_eq!(
        self_bad,
        crate::cloud_auth::ValidateCliTokenOutcome::Invalid {
            reason: "selfhost_token_expired".to_string()
        }
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sync_bridge_live_reauth_refreshes_backend_port_and_attachment_client_after_500_upsert() {
    use crate::cloud_bridge::CloudSyncBridge;
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, MachineId, SessionId, UploadedSessionFile,
        UserId,
    };

    let tmp = tempfile::tempdir().unwrap();
    let old_token = "tok_live_reauth_old";
    let new_token = "tok_live_reauth_new";
    let machine_id = "m-live-reauth-1";
    let user_id = "u_live_reauth";

    let valid_tokens = Arc::new(Mutex::new(BTreeSet::from([old_token.to_string()])));
    let upsert_fail_tokens = Arc::new(Mutex::new(BTreeSet::from([old_token.to_string()])));
    let registered = Arc::new(Mutex::new(BTreeSet::<(String, String)>::new()));
    let can_use_tokens = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let upload_bearers = Arc::new(Mutex::new(Vec::<String>::new()));

    let valid_q = Arc::clone(&valid_tokens);
    let reg_q = Arc::clone(&registered);
    let can_use_q = Arc::clone(&can_use_tokens);
    let valid_m = Arc::clone(&valid_tokens);
    let fail_m = Arc::clone(&upsert_fail_tokens);
    let reg_m = Arc::clone(&registered);
    let valid_s = Arc::clone(&valid_tokens);
    let valid_u = Arc::clone(&valid_tokens);
    let bearers_u = Arc::clone(&upload_bearers);

    let app = Router::new()
        .route(
            "/api/query",
            post(move |Json(body): Json<Value>| {
                let valid = Arc::clone(&valid_q);
                let reg = Arc::clone(&reg_q);
                let can_use = Arc::clone(&can_use_q);
                async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
                    let tok = args
                        .get("token")
                        .or_else(|| args.get("cliToken"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if path == "deviceAuth:validateCliToken" {
                        if valid.lock().contains(tok) {
                            return Json(json!({
                                "valid": true,
                                "userId": user_id,
                                "user": { "id": user_id, "email": "reauth@lody.test", "name": "Reauth" }
                            }))
                            .into_response();
                        }
                        return Json(json!({ "valid": false, "reason": "invalid_token" }))
                            .into_response();
                    }
                    if !valid.lock().contains(tok) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "status": "error", "errorMessage": "invalid token" })),
                        )
                            .into_response();
                    }
                    match path {
                        "deviceAuth:listMyWorkspacesForCliToken" => Json(json!({
                            "status": "success",
                            "value": {
                                "valid": true,
                                "userId": user_id,
                                "workspaces": [
                                    { "id": "ws_alpha", "name": "Alpha", "slug": "alpha", "role": "owner" },
                                    { "id": "ws_beta", "name": "Beta", "slug": "beta", "role": "owner" }
                                ]
                            }
                        }))
                        .into_response(),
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
                            can_use.lock().push((ws.clone(), tok.to_string()));
                            if reg.lock().contains(&(ws, mid)) {
                                Json(json!({ "status": "success", "value": { "allowed": true } }))
                                    .into_response()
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
            }),
        )
        .route(
            "/api/mutation",
            post(move |Json(body): Json<Value>| {
                let valid = Arc::clone(&valid_m);
                let fail = Arc::clone(&fail_m);
                let reg = Arc::clone(&reg_m);
                async move {
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
                    let tok = args
                        .get("cliToken")
                        .or_else(|| args.get("token"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !valid.lock().contains(tok) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "status": "error", "errorMessage": "invalid token" })),
                        )
                            .into_response();
                    }
                    if path == "machines:upsertMachineRegistrationFromCliToken" {
                        if fail.lock().contains(tok) {
                            return (
                                StatusCode::INTERNAL_SERVER_ERROR,
                                Json(json!({ "status": "error", "errorMessage": "Server Error" })),
                            )
                                .into_response();
                        }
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
                        reg.lock().insert((ws, mid));
                        return Json(json!({
                            "status": "success",
                            "value": { "success": true, "existing": false, "sharedWithTeam": false }
                        }))
                        .into_response();
                    }
                    Json(json!({ "status": "success", "value": { "success": true } })).into_response()
                }
            }),
        )
        .route(
            "/api/loro-streams/token",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let valid = Arc::clone(&valid_s);
                async move {
                    let bearer = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.strip_prefix("Bearer "))
                        .unwrap_or("");
                    if !valid.lock().contains(bearer) {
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
                    let ws = body.get("workspaceId").and_then(Value::as_str).unwrap_or("");
                    Json(json!({
                        "token": format!("streams_{ws}"),
                        "gatewayBaseUrl": format!("http://{host}"),
                        "expiresInSecs": 300
                    }))
                    .into_response()
                }
            }),
        )
        .route(
            "/api/workspaces/{ws}/session-files/upload",
            post(move |headers: HeaderMap| {
                let valid = Arc::clone(&valid_u);
                let bearers = Arc::clone(&bearers_u);
                async move {
                    let bearer = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.strip_prefix("Bearer "))
                        .unwrap_or("")
                        .to_string();
                    bearers.lock().push(bearer.clone());
                    if !valid.lock().contains(&bearer) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({ "error": "unauthorized" })),
                        )
                            .into_response();
                    }
                    let file = UploadedSessionFile {
                        block_type: "session_file".to_string(),
                        file_id: "file_1".to_string(),
                        file_name: "note.txt".to_string(),
                        mime_type: "text/plain".to_string(),
                        size_bytes: 5,
                        sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
                            .to_string(),
                        text_preview: true,
                        storage_id: None,
                        download_url: Some("http://127.0.0.1/file_1".to_string()),
                        transport: None,
                        storage_session_id: None,
                        uploaded_at: 1_760_000_000_000,
                    };
                    Json(json!({ "file": file })).into_response()
                }
            }),
        )
        .route(
            "/ds/{*tail}",
            get(|| async {
                (
                    StatusCode::OK,
                    [("stream-next-offset", "0"), ("stream-up-to-date", "true")],
                    Vec::<u8>::new(),
                )
            })
            .post(|| async { (StatusCode::NO_CONTENT, Vec::<u8>::new()) }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    std::fs::write(
        tmp.path().join("credentials.json"),
        serde_json::to_vec(&json!({
            "version": 3,
            "token": old_token,
            "user": { "id": user_id },
            "machine": { "machineId": machine_id }
        }))
        .unwrap(),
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

    let bridge = CloudSyncBridge::from_env_and_data_dir(env, tmp.path()).expect("bridge resolves");
    let clock_arc: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let mut backend_port = bridge.backend_port(Arc::clone(&clock_arc)).unwrap();
    let attachment_client = bridge.attachment_client().unwrap();
    backend_port = crate::attach_cloud_uploader(backend_port, Arc::new(attachment_client));

    let sync_port = Arc::new(TrackingSyncPort::default());
    let handle = bridge
        .with_rooms(Arc::new(crate::fake_rooms::FakeRooms::default()))
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: tmp.path().to_path_buf(),
            machine_id: machine_id.to_string(),
            default_machine_name: "ReauthHost".to_string(),
            cli_version: "0.1.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap: RemoteCatalogBootstrap {
                user_id: user_id.to_string(),
                machine_name: Some("ReauthHost".to_string()),
                workspaces: vec![
                    RemoteCatalogWorkspace {
                        workspace_id: "ws_alpha".to_string(),
                        name: "Alpha".to_string(),
                        slug: "alpha".to_string(),
                        role: "owner".to_string(),
                    },
                    RemoteCatalogWorkspace {
                        workspace_id: "ws_beta".to_string(),
                        name: "Beta".to_string(),
                        slug: "beta".to_string(),
                        role: "owner".to_string(),
                    },
                ],
            },
            sync_port,
            local_push_sink: Arc::new(NoopPushSink),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock: Arc::clone(&clock_arc),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .expect("start sync bridge");

    // Wait until initial 500 registration failures settle for both workspaces.
    let initial_diag = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(diag) = handle.cloud_diagnostics()
                && diag.workspaces.len() == 2
                && diag
                    .workspaces
                    .iter()
                    .all(|w| w.state == RemoteRegistrationState::NotRegistered && !w.online)
            {
                return diag;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("expected initial not_registered diagnostics");
    assert!(!initial_diag.workspaces[0].online);
    assert!(!initial_diag.workspaces[1].online);

    let denied = backend_port
        .control_plane()
        .verify_machine_access(&MachineAccessCheck {
            workspace_id: WorkspaceId("ws_alpha".to_string()),
            requester_user_id: UserId(user_id.to_string()),
            machine_id: Some(MachineId(machine_id.to_string())),
            local_project_id: None,
        })
        .expect("verify_machine_access before re-pairing");
    assert!(matches!(denied, MachineAccessDecision::Denied { .. }));

    // Re-pair on disk preserving the same machineId, and revoke the old token on fake cloud.
    valid_tokens.lock().insert(new_token.to_string());
    valid_tokens.lock().remove(old_token);
    std::fs::write(
        tmp.path().join("credentials.json"),
        serde_json::to_vec(&json!({
            "version": 3,
            "token": new_token,
            "user": { "id": user_id },
            "machine": { "machineId": machine_id }
        }))
        .unwrap(),
    )
    .unwrap();
    handle.trigger_cloud_recheck();

    // Wait for live recovery in both workspaces.
    let recovered_diag = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(diag) = handle.cloud_diagnostics()
                && diag.workspaces.len() == 2
                && diag
                    .workspaces
                    .iter()
                    .all(|w| w.state == RemoteRegistrationState::Registered && w.online)
            {
                return diag;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("expected recovered registered diagnostics");
    assert_eq!(recovered_diag.connection_state, "connected");

    // BackendPort must now send `new_token` without daemon restart.
    for ws in ["ws_alpha", "ws_beta"] {
        let decision = backend_port
            .control_plane()
            .verify_machine_access(&MachineAccessCheck {
                workspace_id: WorkspaceId(ws.to_string()),
                requester_user_id: UserId(user_id.to_string()),
                machine_id: Some(MachineId(machine_id.to_string())),
                local_project_id: None,
            })
            .expect("verify_machine_access after re-pairing");
        assert!(matches!(decision, MachineAccessDecision::Allowed));
    }
    let seen_can_use = can_use_tokens.lock().clone();
    assert!(seen_can_use.contains(&("ws_alpha".to_string(), new_token.to_string())));
    assert!(seen_can_use.contains(&("ws_beta".to_string(), new_token.to_string())));

    // CloudAttachmentClient obtained at startup must also use `new_token`.
    let note_path = tmp.path().join("note.txt");
    std::fs::write(&note_path, b"hello").unwrap();
    backend_port
        .cloud_attachment_upload()
        .expect("cloud attachment uploader")
        .upload_session_file(
            &WorkspaceId("ws_alpha".to_string()),
            &SessionId("sess_1".to_string()),
            &note_path,
            Some("text/plain"),
        )
        .expect("upload succeeds with reloaded bearer token");
    assert_eq!(
        upload_bearers.lock().last().map(String::as_str),
        Some(new_token)
    );

    handle.shutdown();
}

#[tokio::test]
async fn upsert_machine_registration_with_reload_recovers_from_500_when_credentials_updated() {
    let tmp = tempfile::tempdir().unwrap();
    let old_token = "tok_upsert_500_old";
    let new_token = "tok_upsert_500_new";
    let machine_id = "m-upsert-500";
    let user_id = "u_upsert_500";
    let seen_tokens = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_m = Arc::clone(&seen_tokens);

    let app = Router::new()
        .route(
            "/api/query",
            post(|Json(body): Json<Value>| async move {
                let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                if path == "deviceAuth:validateCliToken" {
                    return Json(json!({
                        "valid": true,
                        "userId": "u_upsert_500",
                        "user": { "id": "u_upsert_500", "email": "u@lody.test", "name": "U" }
                    }))
                    .into_response();
                }
                Json(json!({ "status": "success", "value": null })).into_response()
            }),
        )
        .route(
            "/api/mutation",
            post(move |Json(body): Json<Value>| {
                let seen = Arc::clone(&seen_m);
                async move {
                    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
                    let tok = args
                        .get("cliToken")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    seen.lock().push(tok.clone());
                    if tok == old_token {
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({ "status": "error", "errorMessage": "Server Error" })),
                        )
                            .into_response();
                    }
                    Json(json!({
                        "status": "success",
                        "value": { "success": true, "existing": false, "sharedWithTeam": false }
                    }))
                    .into_response()
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    // Write the NEW token to disk (simulating a parallel login updating credentials.json before recheck),
    // while in-memory session still starts with the old broken token.
    std::fs::write(
        tmp.path().join("credentials.json"),
        serde_json::to_vec(&json!({
            "version": 3,
            "token": new_token,
            "user": { "id": user_id },
            "machine": { "machineId": machine_id }
        }))
        .unwrap(),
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

    let mut cfg = CloudSessionConfig::resolve(&env, tmp.path()).unwrap();
    cfg.credentials = CloudCredentials {
        token: old_token.to_string(),
        user_id: Some(user_id.to_string()),
        machine_id: Some(machine_id.to_string()),
        machine_name: None,
    };
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
    let streams = StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let clock_arc: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));

    let coord = CloudCoordinator {
        cloud_user_id: Mutex::new(user_id.to_string()),
        known_cloud_workspaces: Mutex::new(BTreeMap::from([(
            "ws_1".to_string(),
            "owner".to_string(),
        )])),
        ..CloudCoordinator::new(
            RemoteSyncContext {
                host_type: lody_ports::MachineHostType::User,
                session_control: None,
                on_workspace_access_revoked: None,
                preview_control: None,
                provider_check: None,
                code_collab_rpc: None,
                code_collab_streams_auth: None,
                data_dir: tmp.path().to_path_buf(),
                machine_id: machine_id.to_string(),
                default_machine_name: "Host".to_string(),
                cli_version: "0.1.0-test".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: user_id.to_string(),
                    machine_name: Some("Host".to_string()),
                    workspaces: vec![RemoteCatalogWorkspace {
                        workspace_id: "ws_1".to_string(),
                        name: "One".to_string(),
                        slug: "one".to_string(),
                        role: "owner".to_string(),
                    }],
                },
                sync_port,
                local_push_sink: Arc::new(NoopPushSink),
                room_changed_notifier: Arc::new(|_, _| {}),
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock_arc),
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            CloudSessionRuntime::new(convex, cfg, Some(env), None, tmp.path().to_path_buf()),
            streams,
            Arc::new(crate::fake_rooms::FakeRooms::default()),
            CancellationToken::new(),
        )
    };

    coord
        .upsert_machine_registration_with_reload("ws_1")
        .await
        .expect("should reload credentials on 500 and succeed");
    assert_eq!(
        seen_tokens.lock().as_slice(),
        &[old_token.to_string(), new_token.to_string()]
    );
}

#[tokio::test]
async fn ordinary_controls_bind_caller_target_and_turn_before_durable_claim() {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let state = Arc::new(FakeCloudState::default());
    *state.user_id.lock() = "u_reg".into();
    state.valid_tokens.lock().insert("test".into());
    *state.workspaces.lock() = vec!["ws".into()];
    let origin = spawn_fake_cloud(state.clone()).await;
    let tmp = tempfile::tempdir().unwrap();
    let (coord, _handle) = make_coordinator(&origin, tmp.path(), "test", &["ws"], Arc::default());
    assert!(coord.try_bootstrap_workspace_once("ws").await.unwrap());
    let link = coord.workspace_links.lock()["ws"].clone();
    for (index, method) in [
        "session/cancel",
        "session/steer",
        "session/withdraw-input",
        "session/terminate",
        "session/edit-and-resend",
    ]
    .iter()
    .enumerate()
    {
        let params = match index {
            0 => json!({"sessionId":"target","turnId":"current"}),
            1 => {
                json!({"sessionId":"target","expectedTurnId":"current","userTurnId":"next","userId":"u_reg","timestamp":"time","inputConfig":{"prompt":"new"}})
            }
            2 => {
                json!({"sessionId":"target","userTurnId":"queued","userId":"u_reg","requesterSessionId":"author"})
            }
            3 => json!({"sessionId":"target"}),
            _ => {
                json!({"sessionId":"target","expectedUserTurnId":"current","replacementUserTurnId":"next","requestedByUserId":"u_reg","timestamp":"time","inputConfig":{"prompt":"new"}})
            }
        };
        let mut req = json!({"id":format!("rpc-{index}"),"workspaceId":"ws","machineId":"m_reg","method":method,"expiresAt":1_760_000_030_000u64,"replyTo":"ws:rpc:res:a","params":params});
        let intent = req.to_string();
        let digest = hex::encode(Sha256::digest(format!("lody.session-control.v1\0{intent}")));
        for user in ["other", "u_reg"] {
            let claims = json!({"origin":"cli","access":"edit","issuerUserId":user,"requesterUserId":user,"sourceMachineId":"source","expiresAt":1_760_000_060_000u64});
            let token = format!(
                "session-history-read-v2.{}.sig{index}",
                URL_SAFE_NO_PAD.encode(claims.to_string())
            );
            state.proofs.lock().insert(token.clone(), digest.clone());
            req["params"] = json!({"requestToken":token,"intent":intent});
            if user == "other" {
                assert!(coord.run_session_control(&link, &req).await.is_none())
            }
        }
        let mut forged = req.clone();
        forged["params"]["intent"] = json!(intent.replace("target", "different"));
        assert!(coord.run_session_control(&link, &forged).await.is_none());
        let mut stale = req.clone();
        stale["expiresAt"] = json!(1);
        assert!(coord.run_session_control(&link, &stale).await.is_none());
        let mut changed = req.clone();
        changed["id"] = json!("replacement");
        assert!(coord.run_session_control(&link, &changed).await.is_none());
        assert_eq!(
            coord.run_session_control(&link, &req).await,
            Some(json!(["u_reg", method, params]))
        );
        assert!(coord.run_session_control(&link, &req).await.is_none());

        // Web and mobile send the plain params without a token: owner only.
        let plain = json!({"id":format!("plain-{index}"),"workspaceId":"ws","machineId":"m_reg",
            "method":method,"expiresAt":1_760_000_030_000u64,"replyTo":"ws:rpc:res:a",
            "params":params});
        let mut spoof = plain.clone();
        spoof["params"]["userId"] = json!("other");
        assert!(
            coord
                .run_owner_session_control(&link, &spoof)
                .await
                .is_none()
        );
        let mut spoofed_author = plain.clone();
        spoofed_author["params"]["requestedByUserId"] = json!("other");
        assert!(
            coord
                .run_owner_session_control(&link, &spoofed_author)
                .await
                .is_none()
        );
        let mut foreign = plain.clone();
        foreign["params"]["sessionId"] = json!("author");
        assert!(
            coord
                .run_owner_session_control(&link, &foreign)
                .await
                .is_none()
        );
        let mut expired = plain.clone();
        expired["expiresAt"] = json!(1);
        assert!(
            coord
                .run_owner_session_control(&link, &expired)
                .await
                .is_none()
        );
        let mut bare = plain.clone();
        if let Some(p) = bare["params"].as_object_mut() {
            p.remove("userId");
        }
        let mut expected = params.clone();
        if index > 0 {
            expected["userId"] = json!("u_reg");
        }
        assert_eq!(
            coord.run_owner_session_control(&link, &bare).await,
            Some(json!(["u_reg", method, expected]))
        );
    }
    coord.root_cancel.cancel();
}

#[tokio::test(start_paused = true)]
async fn queue_probe_backoff_leaves_capacity_for_other_sessions() {
    use crate::cloud_bridge::SessionWatcherDemand;
    use crate::cloud_link::{
        E2eeWorkspaceAccessProvider, SecretString, TokenSnapshot, WorkspaceStreamMode,
    };
    use crate::convex_client::LoroStreamsAuthToken;
    use lody_ports::PortError;

    struct Throttled(tokio::sync::Notify);
    #[async_trait::async_trait]
    impl E2eeWorkspaceAccessProvider for Throttled {
        fn workspace_stream_mode(&self, _: &str) -> WorkspaceStreamMode {
            WorkspaceStreamMode::Encrypted
        }
        fn allows_remote_pulls(&self, _: &str) -> PortResult<bool> {
            self.0.notify_one();
            Err(PortError::retryable("temporary hold", Some(180_000)))
        }
        async fn fetch_e2ee_content_streams_token(
            &self,
            _: &str,
        ) -> PortResult<LoroStreamsAuthToken> {
            unreachable!()
        }
    }

    let tmp = tempfile::tempdir().unwrap();
    let url = "https://127.0.0.1:1";
    let (coord, _handle) = make_coordinator(url, tmp.path(), "synthetic", &["ws"], Arc::default());
    let gate = Arc::new(Throttled(tokio::sync::Notify::new()));
    *coord.e2ee_provider.write() = Some(gate.clone());
    let link = coord.get_or_create_workspace_link(
        "ws",
        TokenSnapshot {
            token: SecretString::new("synthetic"),
            gateway_base_url: url.into(),
            generation: 1,
            exp_ms: u64::MAX,
        },
    );
    // The fifth session must reach admission before any of the four retries.
    for i in 0..5 {
        coord.request_session_watcher(
            link.clone(),
            format!("s{i}"),
            SessionWatcherDemand::QueueProbe(1),
        );
        tokio::time::timeout(Duration::from_secs(1), gate.0.notified())
            .await
            .expect("a sleeping retry blocked an independent session");
    }
    assert!(link.queue_bootstraps.read().is_empty());
    assert_eq!(link.queue_pulls.available_permits(), 4);
    link.shutdown();
    link.wait_closed().await;
}

#[tokio::test(start_paused = true)]
async fn item54_bootstrap_inflight_reservation_releases_on_abort_or_drop() {
    let tmp = tempfile::tempdir().unwrap();
    let (coord, _handle) = make_coordinator(
        "https://127.0.0.1:1",
        tmp.path(),
        "synthetic",
        &["ws_abort"],
        Arc::default(),
    );

    let guard = coord
        .reserve_workspace_bootstrap("ws_abort")
        .expect("initial reservation must succeed");
    assert!(
        coord.reserve_workspace_bootstrap("ws_abort").is_none(),
        "duplicate reservation while in flight must be rejected"
    );

    let c = Arc::clone(&coord);
    let task = tokio::spawn(async move {
        c.bootstrap_workspace_reserved(guard).await;
    });
    tokio::task::yield_now().await;
    task.abort();
    drop(task.await);

    let guard2 = coord
        .reserve_workspace_bootstrap("ws_abort")
        .expect("aborting bootstrap_workspace_reserved must release bootstrap_inflight on Drop");
    drop(guard2);
    assert!(
        coord.reserve_workspace_bootstrap("ws_abort").is_some(),
        "dropping guard directly must release bootstrap_inflight"
    );
    coord.root_cancel.cancel();
}

#[tokio::test(start_paused = true)]
async fn item55_observed_session_retries_past_three_transient_bootstrap_failures_and_succeeds_on_fifth()
 {
    use crate::cloud_bridge::SessionWatcherDemand;
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use lody_ports::PortError;

    let tmp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let room = DataPlaneRoom::Doc {
        doc_id: "session-s-obs".to_string(),
    };
    sync_port.rooms.script_pulls(
        "ws_obs",
        room.clone(),
        [
            Err(PortError::retryable("transient 1", Some(100))),
            Err(PortError::retryable("transient 2", Some(100))),
            Err(PortError::retryable("transient 3", Some(100))),
            Err(PortError::retryable("transient 4", Some(100))),
            Ok(()),
        ],
    );
    let (coord, _handle) = make_coordinator(
        "https://127.0.0.1:1",
        tmp.path(),
        "synthetic",
        &["ws_obs"],
        Arc::clone(&sync_port),
    );
    let link = coord.get_or_create_workspace_link(
        "ws_obs",
        TokenSnapshot {
            token: SecretString::new("synthetic"),
            gateway_base_url: "https://127.0.0.1:1".into(),
            generation: 1,
            exp_ms: u64::MAX,
        },
    );

    let watcher = coord
        .request_session_watcher(
            Arc::clone(&link),
            "s-obs".to_string(),
            SessionWatcherDemand::RetainObserver,
        )
        .expect("observed session watcher created");

    for _ in 0..80 {
        tokio::time::advance(Duration::from_millis(500)).await;
        tokio::task::yield_now().await;
        if sync_port
            .rooms
            .log()
            .watched
            .contains(&("ws_obs".to_string(), room.clone()))
        {
            break;
        }
    }

    let log = sync_port.rooms.log();
    let pulls = log
        .pulled
        .iter()
        .filter(|(ws, r)| ws == "ws_obs" && r == &room)
        .count();
    assert_eq!(
        pulls, 5,
        "observed session must keep retrying past 3 transient failures and succeed on 5th pull"
    );
    assert!(
        matches!(watcher.boot_signal.0.lock().as_ref(), Some(Ok(()))),
        "observed session boot_signal must resolve Ok after 5th attempt"
    );
    assert!(
        !watcher.cancel.is_cancelled(),
        "observed session watcher must stay alive after bootstrap succeeds"
    );
    assert!(
        log.watched.contains(&("ws_obs".to_string(), room)),
        "observed session must transition into live watch after bootstrap succeeds"
    );

    link.shutdown();
    link.wait_closed().await;
}

#[tokio::test(start_paused = true)]
async fn item55_unobserved_session_gives_up_after_three_transient_bootstrap_failures_and_revocation_stops_immediately()
 {
    use crate::cloud_bridge::SessionWatcherDemand;
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use lody_ports::{PortError, PortErrorKind};

    let tmp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());
    let idle_room = DataPlaneRoom::Doc {
        doc_id: "session-s-idle".to_string(),
    };
    let forbidden_room = DataPlaneRoom::Doc {
        doc_id: "session-s-forbidden".to_string(),
    };
    let revoked_room = DataPlaneRoom::Doc {
        doc_id: "session-s-revoked".to_string(),
    };
    let removed_room = DataPlaneRoom::Doc {
        doc_id: "session-s-removed".to_string(),
    };
    sync_port.rooms.script_pulls(
        "ws_perm",
        idle_room.clone(),
        [
            Err(PortError::retryable("idle transient 1", Some(100))),
            Err(PortError::retryable("idle transient 2", Some(100))),
            Err(PortError::retryable("idle transient 3", Some(100))),
            Ok(()),
        ],
    );
    sync_port.rooms.script_pulls(
        "ws_perm",
        forbidden_room.clone(),
        [
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "member removed 403",
            )),
            Ok(()),
        ],
    );
    sync_port.rooms.script_pulls(
        "ws_perm",
        revoked_room.clone(),
        [Err(PortError::auth_revoked("device revoked")), Ok(())],
    );
    sync_port.rooms.script_pulls(
        "ws_perm",
        removed_room.clone(),
        [
            Err(PortError::retryable(
                "transient before removal",
                Some(5_000),
            )),
            Err(PortError::retryable("must never run", Some(5_000))),
        ],
    );

    let (coord, _handle) = make_coordinator(
        "https://127.0.0.1:1",
        tmp.path(),
        "synthetic",
        &["ws_perm"],
        Arc::clone(&sync_port),
    );
    let link = coord.get_or_create_workspace_link(
        "ws_perm",
        TokenSnapshot {
            token: SecretString::new("synthetic"),
            gateway_base_url: "https://127.0.0.1:1".into(),
            generation: 1,
            exp_ms: u64::MAX,
        },
    );

    // 1. Unobserved session (TransientRead, local_observers == 0) still gives up after 3 failures.
    let idle_watcher = coord
        .request_session_watcher(
            Arc::clone(&link),
            "s-idle".to_string(),
            SessionWatcherDemand::TransientRead { retain_ms: 120_000 },
        )
        .expect("idle watcher");

    // 2. Observed session hitting 403 Forbidden disconnects immediately without retrying.
    let forbidden_watcher = coord
        .request_session_watcher(
            Arc::clone(&link),
            "s-forbidden".to_string(),
            SessionWatcherDemand::RetainObserver,
        )
        .expect("forbidden watcher");

    // 3. Observed session hitting AuthRevoked disconnects immediately without retrying.
    let revoked_watcher = coord
        .request_session_watcher(
            Arc::clone(&link),
            "s-revoked".to_string(),
            SessionWatcherDemand::RetainObserver,
        )
        .expect("revoked watcher");

    // 4. Observed session waiting in transient backoff stops immediately when workspace is removed.
    let removed_watcher = coord
        .request_session_watcher(
            Arc::clone(&link),
            "s-removed".to_string(),
            SessionWatcherDemand::RetainObserver,
        )
        .expect("removed watcher");

    for _ in 0..40 {
        tokio::time::advance(Duration::from_millis(100)).await;
        tokio::task::yield_now().await;
    }

    let count_pulls = |room: &DataPlaneRoom| {
        sync_port
            .rooms
            .log()
            .pulled
            .iter()
            .filter(|(ws, r)| ws == "ws_perm" && r == room)
            .count()
    };

    assert_eq!(
        count_pulls(&idle_room),
        3,
        "unobserved session must stop after 3 transient failures"
    );
    assert!(idle_watcher.cancel.is_cancelled());

    assert_eq!(
        count_pulls(&forbidden_room),
        1,
        "403 Forbidden must not retry even when observed"
    );
    assert!(forbidden_watcher.cancel.is_cancelled());
    assert!(matches!(
        forbidden_watcher.boot_signal.0.lock().as_ref(),
        Some(Err(err)) if err.kind == PortErrorKind::Forbidden
    ));

    assert_eq!(
        count_pulls(&revoked_room),
        1,
        "AuthRevoked must not retry even when observed"
    );
    assert!(revoked_watcher.cancel.is_cancelled());
    assert!(matches!(
        revoked_watcher.boot_signal.0.lock().as_ref(),
        Some(Err(err)) if err.disposition.is_auth_revoked()
    ));

    // Remove workspace while `s-removed` is sleeping in backoff -> must disconnect immediately.
    let pulls_before_remove = count_pulls(&removed_room);
    assert_eq!(pulls_before_remove, 1);
    coord.remove_workspace("ws_perm");
    for _ in 0..20 {
        tokio::time::advance(Duration::from_secs(5)).await;
        tokio::task::yield_now().await;
    }
    assert!(removed_watcher.cancel.is_cancelled());
    assert_eq!(
        count_pulls(&removed_room),
        pulls_before_remove,
        "workspace removal must immediately cancel observed session retries"
    );

    link.wait_closed().await;
}

#[tokio::test(start_paused = true)]
async fn item57_reconnect_cloud_now_breaks_active_watch_resets_backoff_and_respects_revocation() {
    use crate::cloud_bridge::SessionWatcherDemand;
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use crate::roost_watchers::RoostSessionDemand;
    use lody_ports::PortError;

    let tmp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(TrackingSyncPort::default());

    let backoff_room = DataPlaneRoom::Doc {
        doc_id: "session-s-backoff".to_string(),
    };
    let roost_room = DataPlaneRoom::RoostStream {
        session_id: "s-roost-wake".to_string(),
    };
    let revoked_room = DataPlaneRoom::Doc {
        doc_id: "session-s-revoked-wake".to_string(),
    };
    let removed_room = DataPlaneRoom::Doc {
        doc_id: "session-s-removed-wake".to_string(),
    };

    // Script 4 transient failures with huge 30s retry_after delays so waiting for backoff
    // naturally would take >120s, whereas reconnect_cloud_now must wake immediately & reset backoff.
    sync_port.rooms.script_pulls(
        "ws_wake",
        backoff_room.clone(),
        [
            Err(PortError::retryable("offline 1", Some(30_000))),
            Err(PortError::retryable("offline 2", Some(30_000))),
            Err(PortError::retryable("offline 3", Some(30_000))),
            Err(PortError::retryable("offline 4", Some(30_000))),
            Ok(()),
        ],
    );
    sync_port.rooms.script_pulls(
        "ws_revoked",
        revoked_room.clone(),
        [
            Err(PortError::retryable("before revoke", Some(30_000))),
            Ok(()),
        ],
    );
    sync_port.rooms.script_pulls(
        "ws_removed",
        removed_room.clone(),
        [
            Err(PortError::retryable("before remove", Some(30_000))),
            Ok(()),
        ],
    );

    let (coord, handle) = make_coordinator(
        "https://127.0.0.1:1",
        tmp.path(),
        "synthetic",
        &["ws_wake", "ws_revoked", "ws_removed"],
        Arc::clone(&sync_port),
    );
    let make_snap = || TokenSnapshot {
        token: SecretString::new("synthetic"),
        gateway_base_url: "https://127.0.0.1:1".into(),
        generation: 1,
        exp_ms: u64::MAX,
    };
    let wake_link = coord.get_or_create_workspace_link("ws_wake", make_snap());
    let revoked_link = coord.get_or_create_workspace_link("ws_revoked", make_snap());
    let removed_link = coord.get_or_create_workspace_link("ws_removed", make_snap());

    // 1. Live Meta room watch hanging on an existing watch stream.
    let meta_cancel = wake_link.cancel.child_token();
    coord.spawn_room_watch(
        Arc::clone(&wake_link),
        meta_cancel.clone(),
        DataPlaneRoom::Meta,
        None,
    );
    // 2. Observed session stuck in 30s bootstrap backoff.
    let backoff_watcher = coord
        .request_session_watcher(
            Arc::clone(&wake_link),
            "s-backoff".to_string(),
            SessionWatcherDemand::RetainObserver,
        )
        .expect("backoff watcher");
    // 3. Roost room watch hanging on an existing watch stream.
    coord.roost.request_session_sync(
        Arc::clone(&wake_link),
        "s-roost-wake".to_string(),
        RoostSessionDemand::RetainObserver,
    );
    // 4. Revoked & removed workspaces for permission boundary reverse checks.
    let revoked_watcher = coord
        .request_session_watcher(
            Arc::clone(&revoked_link),
            "s-revoked-wake".to_string(),
            SessionWatcherDemand::RetainObserver,
        )
        .expect("revoked watcher");
    let removed_watcher = coord
        .request_session_watcher(
            Arc::clone(&removed_link),
            "s-removed-wake".to_string(),
            SessionWatcherDemand::RetainObserver,
        )
        .expect("removed watcher");

    sync_port
        .rooms
        .wait_for(|log| {
            log.watched
                .iter()
                .any(|(w, r)| w == "ws_wake" && r == &DataPlaneRoom::Meta)
                && log
                    .watched
                    .iter()
                    .any(|(w, r)| w == "ws_wake" && r == &roost_room)
                && log
                    .pulled
                    .iter()
                    .any(|(w, r)| w == "ws_wake" && r == &backoff_room)
                && log
                    .pulled
                    .iter()
                    .any(|(w, r)| w == "ws_revoked" && r == &revoked_room)
                && log
                    .pulled
                    .iter()
                    .any(|(w, r)| w == "ws_removed" && r == &removed_room)
        })
        .await;

    let count_watched = |ws: &str, room: &DataPlaneRoom| {
        sync_port
            .rooms
            .log()
            .watched
            .iter()
            .filter(|(w, r)| w == ws && r == room)
            .count()
    };
    let count_pulls = |ws: &str, room: &DataPlaneRoom| {
        sync_port
            .rooms
            .log()
            .pulled
            .iter()
            .filter(|(w, r)| w == ws && r == room)
            .count()
    };

    assert_eq!(count_watched("ws_wake", &DataPlaneRoom::Meta), 1);
    assert_eq!(count_watched("ws_wake", &roost_room), 1);
    assert_eq!(count_pulls("ws_wake", &backoff_room), 1);
    assert_eq!(count_pulls("ws_revoked", &revoked_room), 1);
    assert_eq!(count_pulls("ws_removed", &removed_room), 1);

    // Revoke ws_revoked and remove ws_removed BEFORE reconnecting.
    revoked_link.auth.revoke("device revoked");
    coord.remove_workspace("ws_removed");
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }

    // Trigger immediate reconnect: active Meta & Roost watches must break & re-watch immediately
    // (within 50ms virtual time, NOT waiting for timeout), and sleeping 30s backoff must wake now!
    assert!(
        handle.reconnect_cloud_now(),
        "reconnect_cloud_now must report active coordinator"
    );
    tokio::time::advance(Duration::from_millis(50)).await;
    sync_port
        .rooms
        .wait_for(|log| {
            log.watched
                .iter()
                .filter(|(w, r)| w == "ws_wake" && r == &DataPlaneRoom::Meta)
                .count()
                >= 2
                && log
                    .watched
                    .iter()
                    .filter(|(w, r)| w == "ws_wake" && r == &roost_room)
                    .count()
                    >= 2
                && log
                    .pulled
                    .iter()
                    .filter(|(w, r)| w == "ws_wake" && r == &backoff_room)
                    .count()
                    >= 2
        })
        .await;
    assert!(
        count_watched("ws_wake", &DataPlaneRoom::Meta) >= 2,
        "Meta watch must break and reconnect immediately on reconnect_cloud_now, got {}",
        count_watched("ws_wake", &DataPlaneRoom::Meta)
    );
    assert!(
        count_watched("ws_wake", &roost_room) >= 2,
        "Roost watch must break and reconnect immediately on reconnect_cloud_now, got {}",
        count_watched("ws_wake", &roost_room)
    );
    assert_eq!(
        count_pulls("ws_wake", &backoff_room),
        2,
        "sleeping 30s session bootstrap must wake immediately on reconnect_cloud_now"
    );

    // Drive remaining 3 transient failures with reconnect_cloud_now — total virtual time < 500ms.
    for expected in 3..=5 {
        assert!(handle.reconnect_cloud_now());
        tokio::time::advance(Duration::from_millis(50)).await;
        for _ in 0..15 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            count_pulls("ws_wake", &backoff_room),
            expected,
            "each reconnect_cloud_now must reset backoff and retry immediately"
        );
    }
    assert!(
        matches!(backoff_watcher.boot_signal.0.lock().as_ref(), Some(Ok(()))),
        "observed session must reach Ok after reconnect-driven retries"
    );

    // Permission reverse checks: revoked & removed workspaces must NEVER reconnect!
    assert!(revoked_watcher.cancel.is_cancelled());
    assert!(removed_watcher.cancel.is_cancelled());
    assert_eq!(
        count_pulls("ws_revoked", &revoked_room),
        1,
        "revoked workspace must never reconnect on reconnect_cloud_now"
    );
    assert_eq!(
        count_pulls("ws_removed", &removed_room),
        1,
        "removed workspace must never reconnect on reconnect_cloud_now"
    );

    // Account logout / auth_revoked reverse check: once logged out, reconnect_cloud_now must not
    // reconnect any previously active workspace.
    let meta_before_logout = count_watched("ws_wake", &DataPlaneRoom::Meta);
    coord.auth_revoked.store(true, Ordering::SeqCst);
    coord.handle_auth_revoked();
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    let _ = handle.reconnect_cloud_now();
    tokio::time::advance(Duration::from_secs(5)).await;
    for _ in 0..15 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        count_watched("ws_wake", &DataPlaneRoom::Meta),
        meta_before_logout,
        "logged-out/auth_revoked coordinator must never reconnect workspaces"
    );

    wake_link.shutdown();
    revoked_link.shutdown();
    removed_link.shutdown();
    wake_link.wait_closed().await;
    revoked_link.wait_closed().await;
    removed_link.wait_closed().await;
}
