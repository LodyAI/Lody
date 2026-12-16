use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientError, MobileClientEventV2, MobileClientStatus,
    MobileEventListenerV2, MobileExternalDocUpdate, MobileKekCustodyBridge, MobileProductionConfig,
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
    let host_bridge = client
        .host_bridge_adapter()
        .expect("host_bridge_adapter lock")
        .expect("host_bridge_adapter attached after start_v2");
    assert!(
        host_bridge.remote_machine_rpc().is_some(),
        "production MobileLodyClient must wire StreamsRemoteMachineRpc into MobileHostBridgeAdapter"
    );

    // 1. Live control plane HTTP check (`POST /api/query`) uses MobileAuthBridge Bearer token.
    let status_json = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                .to_string(),
        )
        .expect("current_token_status succeeds against real 127.0.0.1 server");
    let status_val: Value = serde_json::from_str(&status_json).expect("parse auth status json");
    assert_eq!(status_val["reply"]["data"]["authenticated"], json!(true));
    assert_eq!(status_val["reply"]["data"]["userId"], json!("fallback-u1"));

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
            .is_empty(),
        "R81: mobile current_user_id must not call deviceAuth:listMyWorkspacesForCliToken"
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

#[derive(Clone, Default)]
struct JwtExchangeCapture {
    convex_token_requests: CapturedRequests,
    streams_token_requests: CapturedRequests,
    query_requests: CapturedRequests,
    jwt_seq: Arc<AtomicUsize>,
    fail_next_query_401: Arc<AtomicUsize>,
    streams_ws_url: Arc<Mutex<String>>,
}

fn synthetic_jwt(exp_secs: u64, seq: usize) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(
        json!({ "sub": format!("user-jwt-{seq}"), "aud": "convex", "exp": exp_secs })
            .to_string()
            .as_bytes(),
    );
    let sig = URL_SAFE_NO_PAD.encode(format!("sig-{seq}").as_bytes());
    format!("{header}.{payload}.{sig}")
}

#[test]
fn runtime_call_bus_and_better_auth_convex_jwt_exchange_over_loopback_http() {
    async fn handle_convex_token(
        State(st): State<JwtExchangeCapture>,
        headers: HeaderMap,
    ) -> (StatusCode, Json<Value>) {
        let auth = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        st.convex_token_requests
            .lock()
            .expect("convex_token_requests")
            .push((auth.clone(), "/api/auth/convex/token".to_string()));
        if auth.as_deref() != Some("Bearer better-auth-live-1") {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "code": "UNAUTHORIZED" })),
            );
        }
        let seq = st.jwt_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let now_secs = (wall_clock_epoch_ms() / 1_000) as u64;
        let jwt = synthetic_jwt(now_secs + 600, seq);
        (StatusCode::OK, Json(json!({ "token": jwt })))
    }

    async fn handle_streams_token(
        State(st): State<JwtExchangeCapture>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        let auth = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        let ws = body
            .get("workspaceId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        st.streams_token_requests
            .lock()
            .expect("streams_token_requests")
            .push((auth.clone(), ws));
        if auth.as_deref() != Some("Bearer better-auth-live-1") {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "expected better auth token" })),
            );
        }
        let gateway = st.streams_ws_url.lock().expect("streams_ws_url").clone();
        (
            StatusCode::OK,
            Json(json!({
                "token": "streams-token-ok",
                "expiresIn": 900,
                "gatewayBaseUrl": gateway,
            })),
        )
    }

    async fn handle_query(
        State(st): State<JwtExchangeCapture>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        let args_token = body
            .get("args")
            .and_then(|a| a.get("token"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| {
                headers
                    .get(axum::http::header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .map(ToOwned::to_owned)
            });
        let path = body
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        st.query_requests
            .lock()
            .expect("query_requests")
            .push((args_token, path.clone()));

        if st
            .fail_next_query_401
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |v| v.checked_sub(1))
            .is_ok()
        {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "status": "error",
                    "errorCode": "AUTH_EXPIRED",
                    "errorMessage": "convex jwt expired"
                })),
            );
        }

        let value = match path.as_str() {
            "e2eeAccountPairing:pending" => json!([]),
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

    let capture = JwtExchangeCapture {
        fail_next_query_401: Arc::new(AtomicUsize::new(1)),
        ..JwtExchangeCapture::default()
    };
    let (addr_tx, addr_rx) = std::sync::mpsc::sync_channel::<SocketAddr>(1);
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let capture_for_srv = capture.clone();

    let thread = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build axum rt");
        rt.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind");
            let addr = listener.local_addr().expect("addr");
            *capture_for_srv
                .streams_ws_url
                .lock()
                .expect("streams_ws_url") = format!("http://{addr}/streams");
            addr_tx.send(addr).expect("send addr");
            let app = Router::new()
                .route("/api/auth/convex/token", get(handle_convex_token))
                .route("/api/loro-streams/token", post(handle_streams_token))
                .route("/api/query", post(handle_query))
                .with_state(capture_for_srv);
            axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _closed = shutdown_rx.await;
                })
                .await
                .expect("serve");
        });
    });

    let addr = addr_rx.recv().expect("recv addr");
    let dir = tempfile::tempdir().expect("tempdir");
    let prod_config = MobileProductionConfig {
        server_id: String::new(),
        base_data_dir: dir.path().to_string_lossy().into_owned(),
        initial_workspace_id: Some("ws-s0-bus".to_string()),
        read_only_offline: false,
        instance_id: "inst-s0-bus".to_string(),
        control_api_url: format!("http://{addr}/api"),
        auth_issuer_url: format!("http://{addr}"),
        streams_sync_url: Some(format!("http://{addr}/streams")),
        user_id: None,
    };

    let client = open_mobile_lody_client_production(prod_config).expect("open client");
    let token = Arc::new(Mutex::new(Some("better-auth-live-1".to_string())));
    client
        .start_v2(
            Box::new(DynamicAuthBridge { token }),
            None,
            None,
            Box::new(CapturingListenerV2::default()),
        )
        .expect("start_v2");

    // 1. Unified runtime_call: hello / ping / capabilities
    let hello_json = client
        .runtime_call("hello".to_string(), "{}".to_string())
        .expect("runtime_call hello");
    let hello: Value = serde_json::from_str(&hello_json).expect("parse hello");
    assert_eq!(hello["engine"], json!("rust"));
    assert_eq!(hello["protocolVersion"], json!(1));
    assert_eq!(hello["workspaceId"], json!("ws-s0-bus"));
    assert_eq!(
        hello["supportedMethods"],
        json!(lody_mobile_projection::supported_methods())
    );

    let ping_json = client
        .runtime_call("ping".to_string(), "{}".to_string())
        .expect("runtime_call ping");
    let ping: Value = serde_json::from_str(&ping_json).expect("parse ping");
    assert_eq!(ping["ok"], json!(true));
    assert_eq!(ping["engine"], json!("rust"));
    assert!(ping["timestampMs"].as_u64().is_some());

    let caps_json = client
        .runtime_call("capabilities".to_string(), "{}".to_string())
        .expect("runtime_call capabilities");
    let caps: Value = serde_json::from_str(&caps_json).expect("parse capabilities");
    assert_eq!(caps["engine"], json!("rust"));
    assert_eq!(caps["e2ee"], json!(true));
    assert_eq!(caps["todayNative"], json!(true));
    assert_eq!(
        caps["methods"],
        json!(lody_mobile_projection::supported_methods())
    );

    // 2. execute_json(Extended { namespace: "runtime", action: "ping" }) converges on same path!
    let ext_ping_json = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"extended","namespace":"runtime","action":"ping","schema_version":1,"payload":{}}}"#
                .to_string(),
        )
        .expect("extended runtime ping");
    let ext_ping: Value = serde_json::from_str(&ext_ping_json).expect("parse extended ping");
    assert_eq!(ext_ping["reply"]["data"]["ok"], json!(true));
    assert_eq!(ext_ping["reply"]["data"]["engine"], json!("rust"));
    assert!(
        ext_ping["reply"]["data"]["timestampMs"]
            .as_u64()
            .expect("timestampMs")
            >= ping["timestampMs"].as_u64().expect("ping timestampMs")
    );

    // 3. Unimplemented host-only/unknown methods fail closed with explicit `unsupported_method` code on both surfaces.
    for method in ["listCatalog", "androidEmulatorControl"] {
        let err = client
            .runtime_call(method.to_string(), "{}".to_string())
            .expect_err("unimplemented runtime_call must fail closed");
        assert!(
            matches!(err, MobileClientError::Failed { ref code, .. } if code == "unsupported_method"),
            "expected unsupported_method for {method}, got {err:?}"
        );

        let ext_err = client
            .execute_json(format!(
                r#"{{"schemaVersion":1,"command":{{"domain":"extended","namespace":"runtime","action":"{method}","schema_version":1,"payload":{{}}}}}}"#
            ))
            .expect_err("unimplemented extended runtime must fail closed");
        assert!(
            matches!(ext_err, MobileClientError::Failed { ref code, .. } if code == "unsupported_method"),
            "expected unsupported_method on execute_json for {method}, got {ext_err:?}"
        );
    }

    // 4. current_token_status resolves userId from exchanged Convex JWT `sub` without calling deviceAuth:listMyWorkspacesForCliToken,
    //    and Convex query exchanges Better Auth -> Convex JWT, clears cache on 401, retries once, then reuses cache.
    let status_1 = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                .to_string(),
        )
        .expect("current_token_status resolves userId from JWT sub");
    let status_1_val: Value = serde_json::from_str(&status_1).expect("parse status 1");
    assert_eq!(status_1_val["reply"]["data"]["userId"], json!("user-jwt-1"));

    let pending_1 = client
        .runtime_call(
            "e2eePairListPending".to_string(),
            json!({ "workspaceId": "ws-s0-bus" }).to_string(),
        )
        .expect("first e2eePairListPending succeeds after 401 retry");
    let pending_1_val: Value = serde_json::from_str(&pending_1).expect("parse pending 1");
    assert_eq!(pending_1_val["requests"], json!([]));

    let pending_2 = client
        .runtime_call(
            "e2eePairListPending".to_string(),
            json!({ "workspaceId": "ws-s0-bus" }).to_string(),
        )
        .expect("second e2eePairListPending reuses cached jwt");
    let pending_2_val: Value = serde_json::from_str(&pending_2).expect("parse pending 2");
    assert_eq!(pending_2_val["requests"], json!([]));

    let token_reqs = capture
        .convex_token_requests
        .lock()
        .expect("convex_token_requests")
        .clone();
    assert_eq!(
        token_reqs.len(),
        2,
        "expected 2 /api/auth/convex/token calls (initial + 401 retry, then cached reuse)"
    );
    assert!(
        token_reqs
            .iter()
            .all(|(auth, _)| auth.as_deref() == Some("Bearer better-auth-live-1"))
    );

    let query_reqs = capture
        .query_requests
        .lock()
        .expect("query_requests")
        .clone();
    assert_eq!(query_reqs.len(), 3);
    assert!(
        query_reqs
            .iter()
            .all(|(_, path)| path == "e2eeAccountPairing:pending"),
        "expected only e2eeAccountPairing:pending queries, got {query_reqs:?}"
    );
    let q0_tok = query_reqs[0].0.as_deref().expect("q0 token");
    let q1_tok = query_reqs[1].0.as_deref().expect("q1 token");
    let q2_tok = query_reqs[2].0.as_deref().expect("q2 token");
    assert_eq!(
        q0_tok.split('.').count(),
        3,
        "must send exchanged Convex JWT"
    );
    assert_ne!(q0_tok, q1_tok, "401 retry must mint fresh JWT");
    assert_eq!(q1_tok, q2_tok, "subsequent query must reuse cached JWT");

    // 5. /api/loro-streams/token continues using Better Auth Bearer token directly.
    client
        .verify_plaintext_workspace("ws-s0-bus".to_string())
        .expect("pin plaintext");
    client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"attach","workspace_id":"ws-s0-bus","payload":{}}}"#
                .to_string(),
        )
        .expect("attach workspace");
    let streams_reqs = capture
        .streams_token_requests
        .lock()
        .expect("streams_token_requests")
        .clone();
    assert!(
        streams_reqs.iter().any(
            |(auth, ws)| auth.as_deref() == Some("Bearer better-auth-live-1") && ws == "ws-s0-bus"
        ),
        "expected /api/loro-streams/token to use Better Auth bearer token, got {streams_reqs:?}"
    );

    client.stop().expect("stop");
    let _sent = shutdown_tx.send(());
    let _joined = thread.join();
}

struct TestKekBridge;

impl MobileKekCustodyBridge for TestKekBridge {
    fn wrap_kek(
        &self,
        _namespace: String,
        _key_id: String,
        plaintext_kek: Vec<u8>,
    ) -> Result<Vec<u8>, MobileClientError> {
        let mut out = vec![0xB7];
        out.extend_from_slice(&plaintext_kek);
        Ok(out)
    }

    fn unwrap_kek(
        &self,
        _namespace: String,
        _key_id: String,
        wrapped_kek: Vec<u8>,
    ) -> Result<Vec<u8>, MobileClientError> {
        if wrapped_kek.first() != Some(&0xB7) {
            return Err(MobileClientError::invalid_input("bad kek frame"));
        }
        Ok(wrapped_kek[1..].to_vec())
    }

    fn delete_kek(&self, _namespace: String, _key_id: String) -> Result<(), MobileClientError> {
        Ok(())
    }
}

type RpcCallLog = Arc<Mutex<Vec<(Option<String>, String)>>>;
type WorkspaceRecordStore =
    Arc<Mutex<std::collections::BTreeMap<String, (String, Vec<String>, Vec<String>)>>>;

#[derive(Clone, Default)]
struct DualOriginState {
    issuer_token_404: Arc<std::sync::atomic::AtomicBool>,
    issuer_forbidden_rpc_hits: Arc<AtomicUsize>,
    control_queries: RpcCallLog,
    control_mutations: RpcCallLog,
    control_actions: RpcCallLog,
    workspaces: WorkspaceRecordStore,
}

fn spawn_axum_listener(
    app: Router,
) -> (
    SocketAddr,
    tokio::sync::oneshot::Sender<()>,
    std::thread::JoinHandle<()>,
) {
    let (addr_tx, addr_rx) = std::sync::mpsc::sync_channel::<SocketAddr>(1);
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let thread = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build dual-origin axum rt");
        rt.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind dual-origin");
            let addr = listener.local_addr().expect("addr");
            addr_tx.send(addr).expect("send addr");
            axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _closed = shutdown_rx.await;
                })
                .await
                .expect("serve dual-origin");
        });
    });
    let addr = addr_rx.recv().expect("recv addr");
    (addr, shutdown_tx, thread)
}

#[test]
fn dual_origin_separation_routes_e2ee_and_control_rpcs_to_control_api_url_and_maps_410_to_unavailable()
 {
    let state = DualOriginState::default();

    async fn issuer_token(
        State(st): State<DualOriginState>,
        headers: HeaderMap,
    ) -> (StatusCode, Json<Value>) {
        if st.issuer_token_404.load(Ordering::Acquire) {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "convex token endpoint disabled" })),
            );
        }
        let auth = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok());
        if auth != Some("Bearer session-tok-dual") {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "code": "UNAUTHORIZED" })),
            );
        }
        let now_secs = (wall_clock_epoch_ms() / 1_000) as u64;
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
        let payload = URL_SAFE_NO_PAD.encode(
            json!({ "sub": "user-dual-1", "aud": "convex", "exp": now_secs + 600 })
                .to_string()
                .as_bytes(),
        );
        let sig = URL_SAFE_NO_PAD.encode(b"sig-dual");
        (
            StatusCode::OK,
            Json(json!({ "token": format!("{header}.{payload}.{sig}") })),
        )
    }

    async fn issuer_mutation_410(State(st): State<DualOriginState>) -> (StatusCode, String) {
        st.issuer_forbidden_rpc_hits.fetch_add(1, Ordering::SeqCst);
        (StatusCode::GONE, "Mutation proxy is disabled".to_string())
    }

    async fn issuer_query_action_403(State(st): State<DualOriginState>) -> (StatusCode, String) {
        st.issuer_forbidden_rpc_hits.fetch_add(1, Ordering::SeqCst);
        (StatusCode::FORBIDDEN, "Convex proxy forbidden".to_string())
    }

    async fn control_rpc(
        State(st): State<DualOriginState>,
        kind: &'static str,
        headers: HeaderMap,
        body: Value,
    ) -> (StatusCode, Json<Value>) {
        let auth = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        let path = body
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let args = body.get("args").cloned().unwrap_or(Value::Null);
        match kind {
            "query" => st
                .control_queries
                .lock()
                .expect("q")
                .push((auth.clone(), path.clone())),
            "mutation" => st
                .control_mutations
                .lock()
                .expect("m")
                .push((auth.clone(), path.clone())),
            _ => st
                .control_actions
                .lock()
                .expect("a")
                .push((auth.clone(), path.clone())),
        }

        // Reject raw Better Auth session tokens if R80 ever leaked them.
        if auth.as_deref() == Some("Bearer session-tok-dual") {
            return (
                StatusCode::UNAUTHORIZED,
                Json(
                    json!({ "status": "error", "errorCode": "UNAUTHORIZED", "errorMessage": "raw session token rejected" }),
                ),
            );
        }

        let value = match path.as_str() {
            "e2eeWorkspaces:create" => {
                let ws_id = "ws-dual-1".to_string();
                let rec_hex = args["genesisRecordHex"].as_str().unwrap_or("");
                let genesis_hash = "aa".repeat(32);
                st.workspaces.lock().expect("ws").insert(
                    ws_id.clone(),
                    (
                        genesis_hash.clone(),
                        vec![rec_hex.to_string()],
                        vec![genesis_hash],
                    ),
                );
                json!({ "workspaceId": ws_id })
            }
            "e2eeWorkspaces:appendRecord" => {
                let ws_id = args["workspaceId"].as_str().unwrap_or("");
                let rec_hex = args["recordHex"].as_str().unwrap_or("");
                let mut map = st.workspaces.lock().expect("ws");
                let entry = map.get_mut(ws_id).expect("ws exists");
                let start_idx = entry.1.len();
                entry.1.push(rec_hex.to_string());
                let rec_hash = format!("{:064x}", start_idx + 1);
                entry.2.push(rec_hash.clone());
                let total = entry.1.len();
                json!({
                    "status": "committed",
                    "recordHash": rec_hash,
                    "historyPage": {
                        "workspaceId": ws_id,
                        "genesisHash": entry.0,
                        "checkpoint": { "headHash": rec_hash, "length": total },
                        "startIndex": start_idx,
                        "recordsHex": [rec_hex],
                        "position": format!("p1:{ws_id}:{total}:{rec_hash}"),
                        "nextCursor": Value::Null,
                    }
                })
            }
            "e2eeWorkspaces:history" => {
                let ws_id = args["workspaceId"].as_str().unwrap_or("");
                let map = st.workspaces.lock().expect("ws");
                let entry = map.get(ws_id).expect("ws exists");
                let start = args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
                let total = entry.1.len();
                let head = entry.2.last().cloned().unwrap_or_default();
                let slice = if start >= total {
                    Vec::new()
                } else {
                    entry.1[start..total].to_vec()
                };
                json!({
                    "workspaceId": ws_id,
                    "genesisHash": entry.0,
                    "checkpoint": { "headHash": head, "length": total },
                    "startIndex": start,
                    "recordsHex": slice,
                    "position": format!("p1:{ws_id}:{total}:{head}"),
                    "nextCursor": Value::Null,
                })
            }
            "e2eeAccountPairing:pending" => json!([]),
            "e2eeAutomaticPairing:exchange" => json!({ "ok": true }),
            "e2eeContent:contentStreamsToken" => {
                let now_ms = wall_clock_epoch_ms() as u64;
                json!({
                    "token": "streams-ec-dual-1",
                    "attachmentToken": "att-tok-dual-1",
                    "bucketId": "lody-ec",
                    "gatewayBaseUrl": "https://streams.example.test",
                    "expiresIn": 300,
                    "expiresAt": now_ms + 300_000,
                })
            }
            _ => json!({}),
        };
        (
            StatusCode::OK,
            Json(json!({ "status": "success", "value": value })),
        )
    }

    async fn control_query(
        st: State<DualOriginState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        control_rpc(st, "query", headers, body).await
    }

    async fn control_mutation(
        st: State<DualOriginState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        control_rpc(st, "mutation", headers, body).await
    }

    async fn control_action(
        st: State<DualOriginState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> (StatusCode, Json<Value>) {
        control_rpc(st, "action", headers, body).await
    }

    let issuer_app = Router::new()
        .route("/api/auth/convex/token", get(issuer_token))
        .route("/api/mutation", post(issuer_mutation_410))
        .route("/api/query", post(issuer_query_action_403))
        .route("/api/action", post(issuer_query_action_403))
        .with_state(state.clone());

    let control_app = Router::new()
        .route("/api/query", post(control_query))
        .route("/api/mutation", post(control_mutation))
        .route("/api/action", post(control_action))
        .with_state(state.clone());

    let (issuer_addr, issuer_stop, issuer_thread) = spawn_axum_listener(issuer_app);
    let (control_addr, control_stop, control_thread) = spawn_axum_listener(control_app);
    let issuer_origin = format!("http://{issuer_addr}");
    let control_origin = format!("http://{control_addr}");

    // 1. Split origins: auth_issuer_url -> issuer_origin, control_api_url -> control_origin.
    //    Both E2eeCloudRpcPort (e2eeCreateWorkspace, e2ee_attachment_token) and the dynamic-auth ConvexE2eeBackend
    //    (e2eePairListPending) MUST hit control_origin and NEVER issuer_origin /api/{query,mutation,action}.
    let dir = tempfile::tempdir().expect("tempdir");
    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "srv-dual-origin".to_string(),
        base_data_dir: dir.path().to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-dual".to_string(),
        control_api_url: control_origin.clone(),
        auth_issuer_url: issuer_origin.clone(),
        streams_sync_url: Some("https://streams.example.test".to_string()),
        user_id: None,
    })
    .expect("open dual origin client");
    let token = Arc::new(Mutex::new(Some("session-tok-dual".to_string())));
    client
        .start_v2(
            Box::new(DynamicAuthBridge {
                token: Arc::clone(&token),
            }),
            Some(Box::new(TestKekBridge)),
            None,
            Box::new(CapturingListenerV2::default()),
        )
        .expect("start dual origin client");

    // R81: current_token_status resolves userId from JWT sub without calling deviceAuth:listMyWorkspacesForCliToken.
    let status_json = client
        .execute_json(
            r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                .to_string(),
        )
        .expect("current_token_status");
    let status_val: Value = serde_json::from_str(&status_json).expect("parse status");
    assert_eq!(status_val["reply"]["data"]["userId"], json!("user-dual-1"));

    // E2eeCloudRpcPort -> e2eeWorkspaces:create on control_origin
    let created: Value = serde_json::from_str(
        &client
            .runtime_call(
                "e2eeCreateWorkspace".to_string(),
                json!({ "name": "Dual Origin Vault", "recoveryPassword": "Password-Dual-1!" })
                    .to_string(),
            )
            .expect("e2eeCreateWorkspace succeeds on control_origin"),
    )
    .expect("parse created");
    let ws_id = created["workspaceId"].as_str().expect("ws_id").to_string();

    // ConvexE2eeBackend (BrokeredConvexAuth) -> e2eeAccountPairing:pending on control_origin
    let pending: Value = serde_json::from_str(
        &client
            .runtime_call(
                "e2eePairListPending".to_string(),
                json!({ "workspaceId": ws_id }).to_string(),
            )
            .expect("e2eePairListPending succeeds on control_origin"),
    )
    .expect("parse pending");
    assert_eq!(pending["requests"], json!([]));

    // E2eeCloudRpcPort mutation -> e2eeAutomaticPairing:exchange on control_origin
    let auto_pair: Value = serde_json::from_str(
        &client
            .runtime_call(
                "e2eeAutoPair".to_string(),
                json!({
                    "operation": "respond",
                    "id": "pair-dual-1",
                    "terminal": "declined",
                })
                .to_string(),
            )
            .expect("e2eeAutoPair respond succeeds on control_origin"),
    )
    .expect("parse autoPair");
    assert_eq!(auto_pair["ok"], json!(true));

    // R01: e2ee_attachment_token mints and caches real attachmentToken string from control_origin
    let att1: String = client
        .e2ee_attachment_token(ws_id.clone())
        .expect("e2ee_attachment_token mints");
    assert_eq!(att1, "att-tok-dual-1");

    let att2 = client
        .e2ee_attachment_token(ws_id.clone())
        .expect("e2ee_attachment_token returns cached");
    assert_eq!(att2, att1);
    assert_eq!(
        state
            .control_actions
            .lock()
            .expect("actions")
            .iter()
            .filter(|(_, p)| p == "e2eeContent:contentStreamsToken")
            .count(),
        1,
        "second e2ee_attachment_token call must reuse cached attachmentToken"
    );

    assert_eq!(
        state.issuer_forbidden_rpc_hits.load(Ordering::SeqCst),
        0,
        "issuer_origin /api/{{query,mutation,action}} must never be hit when control_api_url differs"
    );
    assert!(
        !state.control_queries.lock().expect("q").is_empty()
            && !state.control_mutations.lock().expect("m").is_empty(),
        "both control queries and mutations must hit control_origin"
    );
    assert!(
        state
            .control_queries
            .lock()
            .expect("q")
            .iter()
            .all(|(_, p)| p != "deviceAuth:listMyWorkspacesForCliToken")
    );
    client.stop().expect("stop dual origin client");

    // 2. HTTP 410 from /api/mutation must map to UpstreamUnavailable (not InvalidInput).
    let dir_410 = tempfile::tempdir().expect("tempdir 410");
    let client_410 = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "srv-410".to_string(),
        base_data_dir: dir_410.path().to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-410".to_string(),
        control_api_url: issuer_origin.clone(),
        auth_issuer_url: issuer_origin.clone(),
        streams_sync_url: None,
        user_id: Some("user-410".to_string()),
    })
    .expect("open 410 client");
    client_410
        .start_v2(
            Box::new(DynamicAuthBridge {
                token: Arc::clone(&token),
            }),
            Some(Box::new(TestKekBridge)),
            None,
            Box::new(CapturingListenerV2::default()),
        )
        .expect("start 410 client");
    let err_410 = client_410
        .runtime_call(
            "e2eeAutoPair".to_string(),
            json!({
                "operation": "respond",
                "id": "pair-410",
                "terminal": "declined",
            })
            .to_string(),
        )
        .expect_err("HTTP 410 on /api/mutation must fail");
    assert!(
        matches!(err_410, MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"),
        "expected HTTP 410 to map to upstream_unavailable, got {err_410:?}"
    );
    client_410.stop().expect("stop 410 client");

    // 3. R80: 404 from /api/auth/convex/token must fail explicitly without falling back to raw token.
    state.issuer_token_404.store(true, Ordering::Release);
    let mutations_before = state.control_mutations.lock().expect("m").len();
    let dir_404 = tempfile::tempdir().expect("tempdir 404");
    let client_404 = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "srv-404".to_string(),
        base_data_dir: dir_404.path().to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline: false,
        instance_id: "inst-404".to_string(),
        control_api_url: control_origin,
        auth_issuer_url: issuer_origin,
        streams_sync_url: None,
        user_id: Some("user-404".to_string()),
    })
    .expect("open 404 client");
    client_404
        .start_v2(
            Box::new(DynamicAuthBridge { token }),
            Some(Box::new(TestKekBridge)),
            None,
            Box::new(CapturingListenerV2::default()),
        )
        .expect("start 404 client");
    let err_404 = client_404
        .runtime_call(
            "e2eeAutoPair".to_string(),
            json!({
                "operation": "respond",
                "id": "pair-404",
                "terminal": "declined",
            })
            .to_string(),
        )
        .expect_err("404 on /api/auth/convex/token must fail explicitly");
    assert!(
        matches!(err_404, MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"),
        "expected upstream_unavailable on 404 token exchange, got {err_404:?}"
    );
    assert_eq!(
        state.control_mutations.lock().expect("m").len(),
        mutations_before,
        "404 token exchange must never fall back to sending raw credential to /api/mutation"
    );
    client_404.stop().expect("stop 404 client");

    let _sent_issuer = issuer_stop.send(());
    let _sent_control = control_stop.send(());
    let _joined_issuer = issuer_thread.join();
    let _joined_control = control_thread.join();
}
