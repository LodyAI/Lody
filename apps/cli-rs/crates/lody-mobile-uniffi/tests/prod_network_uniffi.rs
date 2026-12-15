use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEventV2, MobileClientStatus,
    MobileEventListenerV2, MobileExternalDocUpdate, MobileProductionConfig,
    open_mobile_lody_client_production,
};
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

type CapturedRequests = Arc<Mutex<Vec<(Option<String>, String)>>>;

#[derive(Clone, Default)]
struct ServerCapture {
    token_requests: CapturedRequests,
    query_requests: CapturedRequests,
    mint_counter: Arc<AtomicUsize>,
    streams_ws_url: Arc<Mutex<String>>,
}

async fn handle_loro_streams_token(
    State(state): State<ServerCapture>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let workspace_id = body
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    if !auth
        .as_deref()
        .is_some_and(|h| h.starts_with("Bearer ") && h.len() > "Bearer ".len())
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "missing bearer token" })),
        );
    }

    state
        .token_requests
        .lock()
        .expect("token_requests lock")
        .push((auth, workspace_id));
    let n = state.mint_counter.fetch_add(1, Ordering::Relaxed) + 1;
    let gateway_url = state
        .streams_ws_url
        .lock()
        .expect("streams_ws_url lock")
        .clone();

    (
        StatusCode::OK,
        Json(json!({
            "token": format!("streams-jwt-{n}"),
            "expiresIn": 900,
            "gatewayBaseUrl": gateway_url,
        })),
    )
}

async fn handle_convex_query(
    State(state): State<ServerCapture>,
    _headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let args_token = body
        .get("args")
        .and_then(|a| a.get("token"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    state
        .query_requests
        .lock()
        .expect("query_requests lock")
        .push((args_token, path.clone()));

    let value = match path.as_str() {
        "deviceAuth:listMyWorkspacesForCliToken" => json!({
            "valid": true,
            "userId": "user-mobile-live",
            "workspaces": [],
        }),
        _ => json!({}),
    };

    (
        StatusCode::OK,
        Json(json!({
            "status": "success",
            "value": value,
        })),
    )
}

struct LocalControlServer {
    addr: SocketAddr,
    capture: ServerCapture,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl LocalControlServer {
    fn spawn() -> Self {
        let capture = ServerCapture::default();
        let (addr_tx, addr_rx) = std::sync::mpsc::sync_channel::<SocketAddr>(1);
        let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
        let capture_for_thread = capture.clone();

        let thread = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("build axum server runtime");
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .expect("bind 127.0.0.1:0");
                let addr = listener.local_addr().expect("local_addr");
                *capture_for_thread
                    .streams_ws_url
                    .lock()
                    .expect("streams_ws_url") = format!("http://{addr}/streams");
                addr_tx.send(addr).expect("send bound addr");

                let app = Router::new()
                    .route("/api/loro-streams/token", post(handle_loro_streams_token))
                    .route("/api/query", post(handle_convex_query))
                    .with_state(capture_for_thread);

                axum::serve(listener, app)
                    .with_graceful_shutdown(async {
                        let _closed = shutdown_rx.await;
                    })
                    .await
                    .expect("serve axum test server");
            });
        });

        let addr = addr_rx.recv().expect("receive bound server addr");
        Self {
            addr,
            capture,
            shutdown_tx: Some(shutdown_tx),
            thread: Some(thread),
        }
    }
}

impl Drop for LocalControlServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _sent = tx.send(());
        }
        if let Some(handle) = self.thread.take() {
            let _joined = handle.join();
        }
    }
}

struct DynamicAuthBridge {
    token: Arc<Mutex<Option<String>>>,
}

impl MobileAuthBridge for DynamicAuthBridge {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(self.token.lock().expect("dynamic token lock").clone())
    }
}

#[derive(Default)]
struct CapturingListenerV2 {
    events: Mutex<Vec<MobileClientEventV2>>,
}

impl MobileEventListenerV2 for CapturingListenerV2 {
    fn on_client_event_v2(&self, event: MobileClientEventV2) {
        self.events.lock().expect("events lock").push(event);
    }

    fn on_external_doc_update(&self, _update: MobileExternalDocUpdate) {}
}

#[allow(clippy::disallowed_methods)]
fn wall_clock_epoch_ms() -> i128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("wall clock after unix epoch")
        .as_millis() as i128
}

#[test]
fn production_client_hits_real_loopback_http_uses_system_clock_and_releases_lock_on_stop() {
    let server = LocalControlServer::spawn();
    let dir = tempfile::tempdir().expect("create tempdir");
    let data_dir = dir.path().to_string_lossy().into_owned();

    let prod_config = MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: data_dir.clone(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-mobile-net-e2e".to_string(),
        control_api_url: format!("http://{}/api", server.addr),
        auth_issuer_url: format!("http://{}", server.addr),
        streams_sync_url: Some(format!("http://{}/streams", server.addr)),
        user_id: Some("fallback-u1".to_string()),
    };

    let client =
        open_mobile_lody_client_production(prod_config.clone()).expect("open production client #1");
    let dynamic_token = Arc::new(Mutex::new(Some("host-bearer-v1".to_string())));

    client
        .start_v2(
            Box::new(DynamicAuthBridge {
                token: Arc::clone(&dynamic_token),
            }),
            None,
            None,
            Box::new(CapturingListenerV2::default()),
        )
        .expect("start production client #1");
    assert!(matches!(client.status(), MobileClientStatus::Ready { .. }));

    // 1. Live control plane HTTP check (`POST /api/query`) uses MobileAuthBridge Bearer token.
    let status_json = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                .to_string(),
        )
        .expect("current_token_status succeeds against real 127.0.0.1 server");
    let status_val: Value = serde_json::from_str(&status_json).expect("parse auth status json");
    assert_eq!(status_val["reply"]["data"]["authenticated"], json!(true));
    assert_eq!(
        status_val["reply"]["data"]["userId"],
        json!("user-mobile-live")
    );

    // 2. Attaching workspace triggers real `POST /api/loro-streams/token` with current bearer token.
    client
        .verify_plaintext_workspace("ws-net-1".to_string())
        .expect("pin ws-net-1");
    client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"attach","workspace_id":"ws-net-1","payload":{}}}"#
                .to_string(),
        )
        .expect("attach ws-net-1");
    {
        let token_reqs = server
            .capture
            .token_requests
            .lock()
            .expect("token_requests lock");
        assert!(
            token_reqs.iter().any(|(auth, ws)| {
                auth.as_deref() == Some("Bearer host-bearer-v1") && ws == "ws-net-1"
            }),
            "expected real POST /api/loro-streams/token with host-bearer-v1, got: {token_reqs:?}"
        );
    }

    // 3. Updating MobileAuthBridge dynamically propagates on next streams token mint.
    *dynamic_token.lock().expect("token lock") = Some("host-bearer-v2".to_string());
    client
        .verify_plaintext_workspace("ws-net-2".to_string())
        .expect("pin ws-net-2");
    client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"attach","workspace_id":"ws-net-2","payload":{}}}"#
                .to_string(),
        )
        .expect("attach ws-net-2 with rotated host token");
    {
        let token_reqs = server
            .capture
            .token_requests
            .lock()
            .expect("token_requests lock");
        assert!(
            token_reqs.iter().any(|(auth, ws)| {
                auth.as_deref() == Some("Bearer host-bearer-v2") && ws == "ws-net-2"
            }),
            "expected updated Bearer host-bearer-v2 on second attach, got: {token_reqs:?}"
        );
    }

    // 4. Real SystemClock check (F03): message/send writes messageQueueUpdatedAt from SystemClock (< 60s delta), never frozen 2025-10-09.
    let before_ms = wall_clock_epoch_ms();
    client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"session","action":"create","workspace_id":"ws-net-1","session_id":"sess-clock-1","payload":{"title":"Real Clock Session"}}}"#
                .to_string(),
        )
        .expect("create session for clock check");
    client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"extended","namespace":"message","action":"send","schema_version":1,"payload":{"workspaceId":"ws-net-1","sessionId":"sess-clock-1","turnId":"turn-clock-1","prompt":"check real clock"}}}"#
                .to_string(),
        )
        .expect("send message for clock check");
    let get_json = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"session","action":"get","workspace_id":"ws-net-1","session_id":"sess-clock-1","payload":{}}}"#
                .to_string(),
        )
        .expect("get session for clock check");
    let after_ms = wall_clock_epoch_ms();
    let session_val: Value = serde_json::from_str(&get_json).expect("parse session json");
    let queued_at_ms = session_val["reply"]["data"]["meta"]["messageQueueUpdatedAt"]
        .as_i64()
        .expect("messageQueueUpdatedAt epoch ms") as i128;
    assert!(
        queued_at_ms > 1_765_000_000_000,
        "messageQueueUpdatedAt must not be frozen at 2025-10-09 (1760000000000), got {queued_at_ms}"
    );
    assert!(
        queued_at_ms >= before_ms - 60_000 && queued_at_ms <= after_ms + 60_000,
        "SystemClock delta >= 60s: queued_at_ms={queued_at_ms}, window=[{before_ms}, {after_ms}]"
    );

    // 5. stop() releases files.lock even while Arc<MobileLodyClient> #1 stays alive; immediate reopen succeeds.
    client.stop().expect("stop production client #1");
    assert_eq!(client.status(), MobileClientStatus::Stopped);
    assert!(
        server
            .capture
            .query_requests
            .lock()
            .expect("query_requests lock")
            .iter()
            .any(|(tok, path)| {
                tok.as_deref() == Some("host-bearer-v1")
                    && path == "deviceAuth:listMyWorkspacesForCliToken"
            })
    );

    let reopened = open_mobile_lody_client_production(prod_config)
        .expect("reopen production client immediately after stop() with zero lock conflict");
    reopened
        .start_v2(
            Box::new(DynamicAuthBridge {
                token: Arc::clone(&dynamic_token),
            }),
            None,
            None,
            Box::new(CapturingListenerV2::default()),
        )
        .expect("start reopened production client #2");
    reopened
        .verify_plaintext_workspace("ws-net-1".to_string())
        .expect("re-pin plaintext workspace after cold reopen");
    let reopened_session_json = reopened
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"session","action":"get","workspace_id":"ws-net-1","session_id":"sess-clock-1","payload":{}}}"#
                .to_string(),
        )
        .expect("persisted session remains readable after stop + reopen");
    let reopened_session_val: Value =
        serde_json::from_str(&reopened_session_json).expect("parse reopened session");
    assert_eq!(
        reopened_session_val["reply"]["data"]["meta"]["title"],
        json!("Real Clock Session")
    );

    reopened.stop().expect("stop reopened client #2");
    drop(client);
}
