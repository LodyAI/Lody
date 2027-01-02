//! Per-session loopback HTTP relay for locally authenticated MCP servers.
//!
//! Keeps upstream OAuth tokens and manual local credentials out of agent HTTP MCP
//! configs: the agent only sees a loopback URL and a random per-lease capability.
//! Each request resolves current credentials through [`McpAuthService`] (refreshing
//! near expiry and retrying once on 401), streams 2xx responses (including GET/SSE),
//! rejects redirects, `Origin`, foreign `Host`, and foreign Linux peer UIDs, and
//! closes immediately on session end, credential reconfigure, sign-out, or shutdown.

use crate::mcp_auth::{McpAuthService, constant_time_eq, random_url_token, validate_oauth_url};
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use futures_util::stream;
use parking_lot::Mutex;
use reqwest::redirect::Policy;
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

const MAX_RELAY_BODY_BYTES: usize = 8 * 1024 * 1024;
const MAX_FORWARDED_HEADER_BYTES: usize = 8192;
const MAX_CONCURRENT_FORWARDS: usize = 4;
const MAX_PENDING_REQUESTS: usize = 32;
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

const FORWARDED_REQUEST_HEADERS: [&str; 5] = [
    "accept",
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "last-event-id",
];

const FORWARDED_SUCCESS_HEADERS: [&str; 3] =
    ["content-type", "mcp-session-id", "mcp-protocol-version"];

const FORWARDED_ERROR_HEADERS: [&str; 2] = ["mcp-session-id", "mcp-protocol-version"];

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct RelayLeaseKey {
    pub(crate) session_owner: String,
    pub(crate) server_id: String,
    pub(crate) target_json: String,
    pub(crate) upstream_url: String,
    pub(crate) base_headers: Vec<(String, String)>,
    pub(crate) auth_revision: u64,
}

#[derive(Default)]
struct RelayRegistryInner {
    leases: BTreeMap<RelayLeaseKey, (String, Weak<RelayLease>)>,
}

#[derive(Default)]
pub(crate) struct McpRelayRegistry {
    inner: Arc<Mutex<RelayRegistryInner>>,
}

/// Active loopback relay lease. Dropping the last `Arc<RelayLease>` stops the
/// loopback listener and aborts all active upstream requests/streams immediately.
pub(crate) struct RelayLease {
    url: String,
    capability: String,
    cancel: CancellationToken,
    registry: Arc<Mutex<RelayRegistryInner>>,
    lease_key: RelayLeaseKey,
}

impl RelayLease {
    pub(crate) fn url(&self) -> &str {
        &self.url
    }

    pub(crate) fn capability(&self) -> &str {
        &self.capability
    }

    pub(crate) fn cancel(&self) {
        self.cancel.cancel();
    }
}

impl Drop for RelayLease {
    fn drop(&mut self) {
        self.cancel.cancel();
        let mut guard = self.registry.lock();
        if guard
            .leases
            .get(&self.lease_key)
            .is_some_and(|(_, weak)| weak.strong_count() == 0)
        {
            guard.leases.remove(&self.lease_key);
        }
    }
}

struct RelayState {
    local_addr: SocketAddr,
    expected_host: String,
    expected_auth: String,
    cred_key: String,
    target_json: String,
    upstream_url: String,
    base_headers: Vec<(String, String)>,
    auth_service: Weak<McpAuthService>,
    http: reqwest::Client,
    cancel: CancellationToken,
    workers: Arc<Semaphore>,
    pending: Arc<AtomicUsize>,
}

struct PendingGuard(Arc<AtomicUsize>);

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl McpRelayRegistry {
    pub(crate) fn existing(&self, key: &RelayLeaseKey) -> Option<Arc<RelayLease>> {
        let mut guard = self.inner.lock();
        if let Some((_, weak)) = guard.leases.get(key) {
            if let Some(lease) = weak.upgrade()
                && !lease.cancel.is_cancelled()
            {
                return Some(lease);
            }
            guard.leases.remove(key);
        }
        None
    }

    pub(crate) async fn acquire_or_start(
        &self,
        lease_key: RelayLeaseKey,
        cred_key: String,
        auth_service: &Arc<McpAuthService>,
        shutdown_parent: &CancellationToken,
    ) -> Result<Arc<RelayLease>, &'static str> {
        if let Some(existing) = self.existing(&lease_key) {
            return Ok(existing);
        }
        if !lody_env::loopback_peer_uid::can_read_proc_net_tcp() {
            return Err("connection_failed");
        }
        validate_oauth_url(&lease_key.upstream_url)?;

        let http = reqwest::Client::builder()
            .redirect(Policy::none())
            .connect_timeout(UPSTREAM_CONNECT_TIMEOUT)
            .build()
            .map_err(|_| "connection_failed")?;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| "connection_failed")?;
        let local_addr = listener.local_addr().map_err(|_| "connection_failed")?;
        let port = local_addr.port();
        let url = format!("http://127.0.0.1:{port}/mcp");
        let capability = random_url_token();
        let cancel = shutdown_parent.child_token();

        let state = Arc::new(RelayState {
            local_addr,
            expected_host: format!("127.0.0.1:{port}"),
            expected_auth: format!("Bearer {capability}"),
            cred_key: cred_key.clone(),
            target_json: lease_key.target_json.clone(),
            upstream_url: lease_key.upstream_url.clone(),
            base_headers: lease_key.base_headers.clone(),
            auth_service: Arc::downgrade(auth_service),
            http,
            cancel: cancel.clone(),
            workers: Arc::new(Semaphore::new(MAX_CONCURRENT_FORWARDS)),
            pending: Arc::new(AtomicUsize::new(0)),
        });

        let lease = Arc::new(RelayLease {
            url,
            capability,
            cancel: cancel.clone(),
            registry: Arc::clone(&self.inner),
            lease_key: lease_key.clone(),
        });

        let inserted = {
            let mut guard = self.inner.lock();
            if let Some((_, weak)) = guard.leases.get(&lease_key)
                && let Some(existing) = weak.upgrade()
                && !existing.cancel.is_cancelled()
            {
                return Ok(existing);
            }
            guard
                .leases
                .insert(lease_key, (cred_key, Arc::downgrade(&lease)));
            true
        };
        if !inserted {
            return Err("connection_failed");
        }

        let app = Router::new()
            .fallback(any(handle_relay_request))
            .layer(DefaultBodyLimit::max(MAX_RELAY_BODY_BYTES))
            .with_state(state);

        let task_cancel = cancel.clone();
        lody_task_scope::spawn_named("runtime.mcp_loopback_relay", async move {
            let make_svc = app.into_make_service_with_connect_info::<SocketAddr>();
            let server = axum::serve(listener, make_svc);
            tokio::select! {
                _ = task_cancel.cancelled() => {}
                res = server => {
                    if let Err(err) = res {
                        lody_telemetry::tracing::debug!(error = %err, "MCP loopback relay exited");
                    }
                }
            }
        });

        Ok(lease)
    }

    /// Cancels and removes all active relays bound to `cred_key` (for configure/sign-out).
    pub(crate) fn revoke_by_cred_key(&self, cred_key: &str) -> usize {
        let revoked: Vec<Arc<RelayLease>> = {
            let mut guard = self.inner.lock();
            let matching: Vec<RelayLeaseKey> = guard
                .leases
                .iter()
                .filter(|(_, (ck, _))| ck == cred_key)
                .map(|(lease_key, _)| lease_key.clone())
                .collect();
            let mut out = Vec::new();
            for key in matching {
                if let Some((_, weak)) = guard.leases.remove(&key)
                    && let Some(lease) = weak.upgrade()
                {
                    out.push(lease);
                }
            }
            out
        };
        let count = revoked.len();
        for lease in revoked {
            lease.cancel();
        }
        count
    }

    pub(crate) fn shutdown(&self) {
        let all: Vec<Arc<RelayLease>> = {
            let mut guard = self.inner.lock();
            let entries = std::mem::take(&mut guard.leases);
            entries
                .into_values()
                .filter_map(|(_, weak)| weak.upgrade())
                .collect()
        };
        for lease in all {
            lease.cancel();
        }
    }
}

fn plain_response(status: StatusCode, body: impl Into<String>) -> Response {
    let mut resp = Response::new(Body::from(body.into()));
    *resp.status_mut() = status;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn unavailable_response() -> Response {
    plain_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "MCP connection unavailable. Check this service in Lody Settings.",
    )
}

async fn handle_relay_request(
    State(state): State<Arc<RelayState>>,
    ConnectInfo(peer_addr): ConnectInfo<SocketAddr>,
    req: Request<Body>,
) -> Response {
    if state.cancel.is_cancelled() {
        return unavailable_response();
    }
    let headers = req.headers();
    let host_ok = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|host| host == state.expected_host);
    let auth_ok = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|auth| constant_time_eq(auth.as_bytes(), state.expected_auth.as_bytes()));
    if headers.contains_key(header::ORIGIN) || !host_ok || !auth_ok {
        return StatusCode::FORBIDDEN.into_response();
    }
    if req.uri().path() != "/mcp"
        || req.uri().query().is_some()
        || !matches!(*req.method(), Method::POST | Method::GET | Method::DELETE)
    {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    if !lody_env::loopback_peer_uid::verify_linux_loopback_peer_uid(peer_addr, state.local_addr) {
        return StatusCode::FORBIDDEN.into_response();
    }

    let prev = state.pending.fetch_add(1, Ordering::SeqCst);
    let _pending_guard = PendingGuard(Arc::clone(&state.pending));
    if prev >= MAX_PENDING_REQUESTS {
        return plain_response(StatusCode::SERVICE_UNAVAILABLE, "MCP connection is busy.");
    }

    let permit = tokio::select! {
        _ = state.cancel.cancelled() => return unavailable_response(),
        res = state.workers.clone().acquire_owned() => match res {
            Ok(p) => p,
            Err(_) => return unavailable_response(),
        }
    };

    let method = req.method().clone();
    let client_headers = collect_forwarded_client_headers(req.headers());
    let body_bytes = if method == Method::POST {
        match axum::body::to_bytes(req.into_body(), MAX_RELAY_BODY_BYTES).await {
            Ok(b) => Some(b),
            Err(_) => {
                return plain_response(StatusCode::PAYLOAD_TOO_LARGE, "MCP request is too large.");
            }
        }
    } else {
        None
    };

    let Some(auth_service) = state.auth_service.upgrade() else {
        return unavailable_response();
    };

    let (creds, used_access_token) = match auth_service
        .resolve_http_local_headers_for_relay(
            &state.cred_key,
            &state.target_json,
            &state.upstream_url,
            false,
            None,
        )
        .await
    {
        Ok(res) => res,
        Err(_) => return unavailable_response(),
    };

    let mut upstream = match forward_once(
        &state,
        &method,
        &client_headers,
        &creds,
        body_bytes.as_ref(),
    )
    .await
    {
        Ok(resp) => resp,
        Err(()) => return unavailable_response(),
    };

    if upstream.status() == reqwest::StatusCode::UNAUTHORIZED {
        let first_challenge = upstream
            .headers()
            .get(reqwest::header::WWW_AUTHENTICATE)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        drop(upstream);
        if let Ok((fresh_creds, _)) = auth_service
            .resolve_http_local_headers_for_relay(
                &state.cred_key,
                &state.target_json,
                &state.upstream_url,
                true,
                used_access_token.as_deref(),
            )
            .await
            && let Ok(retried) = forward_once(
                &state,
                &method,
                &client_headers,
                &fresh_creds,
                body_bytes.as_ref(),
            )
            .await
        {
            upstream = retried;
        } else {
            if let Some(challenge) = first_challenge {
                auth_service
                    .observe_oauth_challenge_for_relay(
                        &state.cred_key,
                        &state.target_json,
                        &state.upstream_url,
                        &challenge,
                    )
                    .await;
            }
            return unavailable_response();
        }
    }

    let status = StatusCode::from_u16(upstream.status().as_u16())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);

    if status == StatusCode::UNAUTHORIZED {
        if let Some(challenge) = upstream
            .headers()
            .get(reqwest::header::WWW_AUTHENTICATE)
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned)
        {
            auth_service
                .observe_oauth_challenge_for_relay(
                    &state.cred_key,
                    &state.target_json,
                    &state.upstream_url,
                    &challenge,
                )
                .await;
        }
        return unavailable_response();
    }

    if status.is_redirection() {
        return unavailable_response();
    }

    if !status.is_success() {
        let bodyless = matches!(
            status,
            StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT | StatusCode::NOT_MODIFIED
        );
        let mut out = if bodyless {
            Response::new(Body::empty())
        } else {
            let mut r = Response::new(Body::from(format!(
                "MCP upstream responded with HTTP {}.",
                status.as_u16()
            )));
            r.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            );
            r
        };
        *out.status_mut() = status;
        out.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        copy_upstream_headers(
            upstream.headers(),
            out.headers_mut(),
            &FORWARDED_ERROR_HEADERS,
        );
        return out;
    }

    let mut out_headers = HeaderMap::new();
    out_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    copy_upstream_headers(
        upstream.headers(),
        &mut out_headers,
        &FORWARDED_SUCCESS_HEADERS,
    );

    let cancel = state.cancel.clone();
    let body_stream = stream::unfold(
        (upstream, cancel, permit),
        |(mut resp, cancel, permit)| async move {
            let next = tokio::select! {
                _ = cancel.cancelled() => return None,
                chunk = resp.chunk() => chunk,
            };
            match next {
                Ok(Some(bytes)) => {
                    Some((Ok::<Bytes, std::io::Error>(bytes), (resp, cancel, permit)))
                }
                Ok(None) => None,
                Err(err) => Some((Err(std::io::Error::other(err)), (resp, cancel, permit))),
            }
        },
    );
    let mut out = Response::new(Body::from_stream(body_stream));
    *out.status_mut() = status;
    *out.headers_mut() = out_headers;
    out
}

fn collect_forwarded_client_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for name in FORWARDED_REQUEST_HEADERS {
        if let Some(val) = headers.get(name).and_then(|v| v.to_str().ok())
            && val.len() <= MAX_FORWARDED_HEADER_BYTES
        {
            out.push((name.to_string(), val.to_string()));
        }
    }
    out
}

fn copy_upstream_headers(from: &reqwest::header::HeaderMap, to: &mut HeaderMap, names: &[&str]) {
    for &name in names {
        if let Some(val) = from.get(name).and_then(|v| v.to_str().ok())
            && let (Ok(hn), Ok(hv)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(val),
            )
        {
            to.insert(hn, hv);
        }
    }
}

async fn forward_once(
    state: &RelayState,
    method: &Method,
    client_headers: &[(String, String)],
    credentials: &BTreeMap<String, String>,
    body: Option<&Bytes>,
) -> Result<reqwest::Response, ()> {
    let req_method = match *method {
        Method::POST => reqwest::Method::POST,
        Method::GET => reqwest::Method::GET,
        Method::DELETE => reqwest::Method::DELETE,
        _ => return Err(()),
    };
    let mut merged: BTreeMap<String, String> = BTreeMap::new();
    for (k, v) in &state.base_headers {
        merged.insert(k.to_ascii_lowercase(), v.clone());
    }
    for (k, v) in credentials {
        merged.insert(k.to_ascii_lowercase(), v.clone());
    }
    for (k, v) in client_headers {
        merged.insert(k.to_ascii_lowercase(), v.clone());
    }
    let mut builder = state.http.request(req_method, &state.upstream_url);
    for (k, v) in merged {
        builder = builder.header(k, v);
    }
    if let Some(b) = body {
        builder = builder.body(b.clone());
    }
    tokio::select! {
        _ = state.cancel.cancelled() => Err(()),
        res = builder.send() => res.map_err(|_| ()),
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use crate::mcp_auth::McpAuthService;
    use lody_ports::{MachineId, UserId, VirtualClock, WorkspaceId};
    use parking_lot::RwLock;
    use serde_json::{Value, json};
    use std::sync::atomic::AtomicUsize;

    struct RotatingUpstreamState {
        current_access: parking_lot::Mutex<String>,
        current_refresh: parking_lot::Mutex<String>,
        refresh_calls: AtomicUsize,
        refresh_delay: Duration,
    }

    async fn spawn_rotating_upstream(
        refresh_delay: Duration,
    ) -> (
        String,
        Arc<RotatingUpstreamState>,
        tokio::task::JoinHandle<()>,
    ) {
        let st = Arc::new(RotatingUpstreamState {
            current_access: parking_lot::Mutex::new("tok-v1".to_string()),
            current_refresh: parking_lot::Mutex::new("rt-v1".to_string()),
            refresh_calls: AtomicUsize::new(0),
            refresh_delay,
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let base_for_srv = base_url.clone();
        let st_for_srv = Arc::clone(&st);

        let app = Router::new()
            .route(
                "/.well-known/oauth-protected-resource",
                axum::routing::get({
                    let base = base_for_srv.clone();
                    move || {
                        let base = base.clone();
                        async move {
                            axum::Json(json!({
                                "resource": format!("{base}/mcp"),
                                "authorization_servers": [base],
                            }))
                        }
                    }
                }),
            )
            .route(
                "/.well-known/oauth-authorization-server",
                axum::routing::get({
                    let base = base_for_srv.clone();
                    move || {
                        let base = base.clone();
                        async move {
                            axum::Json(json!({
                                "issuer": base,
                                "authorization_endpoint": format!("{base}/authorize"),
                                "token_endpoint": format!("{base}/token"),
                                "registration_endpoint": format!("{base}/register"),
                            }))
                        }
                    }
                }),
            )
            .route(
                "/register",
                axum::routing::post(|| async {
                    (
                        StatusCode::CREATED,
                        axum::Json(json!({ "client_id": "dyn-client-1" })),
                    )
                }),
            )
            .route(
                "/token",
                axum::routing::post({
                    let st = Arc::clone(&st_for_srv);
                    move |body: String| {
                        let st = Arc::clone(&st);
                        async move {
                            let params: BTreeMap<String, String> =
                                url::form_urlencoded::parse(body.as_bytes())
                                    .into_owned()
                                    .collect();
                            match params.get("grant_type").map(String::as_str) {
                                Some("authorization_code") => axum::Json(json!({
                                    "access_token": st.current_access.lock().clone(),
                                    "token_type": "Bearer",
                                    "refresh_token": st.current_refresh.lock().clone(),
                                    "expires_in": 60,
                                }))
                                .into_response(),
                                Some("refresh_token") => {
                                    if !st.refresh_delay.is_zero() {
                                        tokio::time::sleep(st.refresh_delay).await;
                                    }
                                    let n = st.refresh_calls.fetch_add(1, Ordering::SeqCst) + 1;
                                    let supplied = params
                                        .get("refresh_token")
                                        .map(String::as_str)
                                        .unwrap_or("");
                                    let expected = st.current_refresh.lock().clone();
                                    if supplied != expected {
                                        return (
                                            StatusCode::BAD_REQUEST,
                                            axum::Json(json!({ "error": "invalid_grant" })),
                                        )
                                            .into_response();
                                    }
                                    let next_access = format!("tok-v{}", n + 1);
                                    let next_refresh = format!("rt-v{}", n + 1);
                                    *st.current_access.lock() = next_access.clone();
                                    *st.current_refresh.lock() = next_refresh.clone();
                                    axum::Json(json!({
                                        "access_token": next_access,
                                        "token_type": "Bearer",
                                        "refresh_token": next_refresh,
                                        "expires_in": 60,
                                    }))
                                    .into_response()
                                }
                                _ => StatusCode::BAD_REQUEST.into_response(),
                            }
                        }
                    }
                }),
            )
            .route(
                "/mcp",
                axum::routing::any({
                    let st = Arc::clone(&st_for_srv);
                    move |req: Request<Body>| {
                        let st = Arc::clone(&st);
                        async move {
                            if req.headers().get("accept").and_then(|v| v.to_str().ok())
                                == Some("application/x-trigger-redirect")
                            {
                                let mut r = Response::new(Body::empty());
                                *r.status_mut() = StatusCode::FOUND;
                                r.headers_mut().insert(
                                    header::LOCATION,
                                    HeaderValue::from_static("http://evil.invalid/steal"),
                                );
                                return r;
                            }
                            let expected = format!("Bearer {}", st.current_access.lock());
                            let auth = req
                                .headers()
                                .get(header::AUTHORIZATION)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("");
                            if auth != expected {
                                let mut r = Response::new(Body::from("unauthorized"));
                                *r.status_mut() = StatusCode::UNAUTHORIZED;
                                return r;
                            }
                            if *req.method() == Method::GET {
                                let sse = stream::iter(vec![
                                    Ok::<Bytes, std::io::Error>(Bytes::from_static(
                                        b"data: chunk-1\n\n",
                                    )),
                                    Ok::<Bytes, std::io::Error>(Bytes::from_static(
                                        b"data: chunk-2\n\n",
                                    )),
                                ]);
                                let mut r = Response::new(Body::from_stream(sse));
                                r.headers_mut().insert(
                                    header::CONTENT_TYPE,
                                    HeaderValue::from_static("text/event-stream"),
                                );
                                return r;
                            }
                            let mut r = Response::new(Body::from(
                                json!({ "ok": true, "token": st.current_access.lock().clone() })
                                    .to_string(),
                            ));
                            r.headers_mut().insert(
                                header::CONTENT_TYPE,
                                HeaderValue::from_static("application/json"),
                            );
                            r
                        }
                    }
                }),
            );

        let handle = tokio::spawn(async move {
            let _res = axum::serve(listener, app).await;
        });
        (base_url, st, handle)
    }

    async fn sign_in_oauth(
        svc: &Arc<McpAuthService>,
        ws: &WorkspaceId,
        user: &UserId,
        server_id: &str,
        mcp_url: &str,
    ) -> Value {
        let server = json!({
            "id": server_id,
            "name": "Relay OAuth",
            "transport": "http",
            "connection": {
                "transport": "http",
                "url": mcp_url,
                "authentication": "local",
            }
        });
        let auth = svc
            .handle_authentication(
                ws,
                user,
                &json!({ "server": server, "action": "authorize" }),
            )
            .await
            .unwrap();
        let auth_url = url::Url::parse(auth["authorizationUrl"].as_str().unwrap()).unwrap();
        let qp: BTreeMap<String, String> = auth_url.query_pairs().into_owned().collect();
        let done = svc
            .handle_authentication(
                ws,
                user,
                &json!({
                    "server": server,
                    "action": "complete",
                    "attemptId": auth["attemptId"],
                    "callbackUrl": format!("{}?code=good&state={}", qp["redirect_uri"], qp["state"]),
                }),
            )
            .await
            .unwrap();
        assert_eq!(done["status"], "authorized");
        server
    }

    #[tokio::test]
    async fn relay_security_streaming_401_refresh_digest_stability_and_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let machine = MachineId("m-relay".into());
        let ws = WorkspaceId("ws-relay".into());
        let user = UserId("u-owner".into());
        let svc = Arc::new(McpAuthService::new(
            machine,
            Some(dir.path().to_path_buf()),
            clock.clone(),
            Arc::new(RwLock::new(None)),
            Arc::new(RwLock::new(None)),
        ));

        let (base_url, upstream, srv) = spawn_rotating_upstream(Duration::ZERO).await;
        let mcp_url = format!("{base_url}/mcp");
        let server = sign_in_oauth(&svc, &ws, &user, "srv-1", &mcp_url).await;
        let target_json = json!({
            "transport": "http",
            "url": mcp_url,
            "authentication": "local",
        })
        .to_string();

        let lease1 = svc
            .prepare_http_relay(
                "ws-relay:sess-1",
                &ws,
                &user,
                "srv-1",
                &target_json,
                &mcp_url,
                vec![],
            )
            .await
            .expect("prepare relay");
        assert_ne!(lease1.capability(), "tok-v1");
        let relay_url = lease1.url().to_string();
        let cap_header = format!("Bearer {}", lease1.capability());
        let client = reqwest::Client::builder()
            .redirect(Policy::none())
            .build()
            .unwrap();

        // 1. Security checks: Origin, foreign Host, wrong capability, wrong path/method.
        assert_eq!(
            client
                .post(&relay_url)
                .header("Authorization", &cap_header)
                .header("Origin", "https://evil.example")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            client
                .post(&relay_url)
                .header("Authorization", &cap_header)
                .header("Host", "evil.example:80")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            client
                .post(&relay_url)
                .header("Authorization", "Bearer wrong-cap")
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(
            client
                .put(&relay_url)
                .header("Authorization", &cap_header)
                .send()
                .await
                .unwrap()
                .status(),
            405
        );

        // 2. Rejects redirects (302 -> 503, never follows).
        assert_eq!(
            client
                .post(&relay_url)
                .header("Authorization", &cap_header)
                .header("Accept", "application/x-trigger-redirect")
                .send()
                .await
                .unwrap()
                .status(),
            503
        );

        // 3. Preserves GET/SSE streaming.
        let sse_resp = client
            .get(&relay_url)
            .header("Authorization", &cap_header)
            .header("Accept", "text/event-stream")
            .send()
            .await
            .unwrap();
        assert_eq!(sse_resp.status(), 200);
        assert_eq!(
            sse_resp.headers().get("content-type").unwrap(),
            "text/event-stream"
        );
        assert_eq!(
            sse_resp.text().await.unwrap(),
            "data: chunk-1\n\ndata: chunk-2\n\n"
        );

        // 4. Mid-session expiry / upstream 401 -> single forced refresh & retry succeeds.
        *upstream.current_access.lock() = "tok-server-invalidated".to_string();
        let post_resp = client
            .post(&relay_url)
            .header("Authorization", &cap_header)
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(post_resp.status(), 200);
        let body: Value = post_resp.json().await.unwrap();
        assert_eq!(body["token"], "tok-v2");
        assert_eq!(upstream.refresh_calls.load(Ordering::SeqCst), 1);

        // 5. Mount digest stability: re-preparing after background refresh reuses same lease/URL/capability.
        let lease2 = svc
            .prepare_http_relay(
                "ws-relay:sess-1",
                &ws,
                &user,
                "srv-1",
                &target_json,
                &mcp_url,
                vec![],
            )
            .await
            .expect("re-prepare relay");
        assert_eq!(lease1.url(), lease2.url());
        assert_eq!(lease1.capability(), lease2.capability());

        // 6. Sign-out immediately revokes the live relay so running session loses access.
        let signed_out = svc
            .handle_authentication(
                &ws,
                &user,
                &json!({ "server": server, "action": "signout" }),
            )
            .await
            .unwrap();
        assert_eq!(signed_out["status"], "required");
        // Give the cancelled server task a tick to tear down its listener.
        tokio::task::yield_now().await;
        let after_signout = client
            .post(&relay_url)
            .header("Authorization", &cap_header)
            .body("{}")
            .send()
            .await;
        assert!(
            after_signout.is_err() || after_signout.as_ref().is_ok_and(|r| r.status() == 503),
            "running relay must lose access after signout, got: {after_signout:?}"
        );

        drop(lease2);
        drop(lease1);
        srv.abort();
    }

    #[tokio::test]
    async fn concurrent_refresh_serializes_rotating_tokens_and_propagates_save_failure() {
        let dir = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let machine = MachineId("m-lock".into());
        let ws = WorkspaceId("ws-lock".into());
        let user = UserId("u-owner".into());
        let svc = Arc::new(McpAuthService::new(
            machine.clone(),
            Some(dir.path().to_path_buf()),
            clock.clone(),
            Arc::new(RwLock::new(None)),
            Arc::new(RwLock::new(None)),
        ));

        let (base_url, upstream, srv) = spawn_rotating_upstream(Duration::from_millis(40)).await;
        let mcp_url = format!("{base_url}/mcp");
        let _server = sign_in_oauth(&svc, &ws, &user, "srv-lock", &mcp_url).await;
        let key = crate::mcp_mounts::auth_local::credential_key(&machine, &ws, &user, "srv-lock")
            .unwrap();
        let target_json = json!({
            "transport": "http",
            "url": mcp_url,
            "authentication": "local",
        })
        .to_string();

        // Advance into near-expiry window and launch 4 concurrent refreshes against a
        // single-use rotating refresh token.
        clock.advance_ms(45_000);
        let mut joins = Vec::new();
        for _ in 0..4 {
            let s = Arc::clone(&svc);
            let k = key.clone();
            let tj = target_json.clone();
            let u = mcp_url.clone();
            joins.push(tokio::spawn(async move {
                s.resolve_http_local_headers_for_relay(&k, &tj, &u, false, None)
                    .await
            }));
        }
        for j in joins {
            let (hdrs, tok) = j.await.unwrap().expect("serialized refresh must succeed");
            assert_eq!(tok.as_deref(), Some("tok-v2"));
            assert_eq!(
                hdrs.get("authorization").map(String::as_str),
                Some("Bearer tok-v2")
            );
        }
        assert_eq!(
            upstream.refresh_calls.load(Ordering::SeqCst),
            1,
            "rotating refresh token must be exchanged exactly once across concurrent callers"
        );

        // Save failure on refresh must be reported (not swallowed). Root ignores directory modes.
        #[cfg(unix)]
        if !rustix::process::geteuid().is_root() {
            use std::os::unix::fs::PermissionsExt;
            let vault_dir = dir
                .path()
                .join(crate::mcp_mounts::auth_local::MCP_AUTH_DIR_NAME);
            std::fs::set_permissions(&vault_dir, std::fs::Permissions::from_mode(0o500)).unwrap();
            clock.advance_ms(65_000);
            let err = svc
                .resolve_http_local_headers_for_relay(&key, &target_json, &mcp_url, false, None)
                .await
                .expect_err("unwritable vault must report save failure instead of swallowing");
            assert_eq!(err, "storage_unavailable");
            std::fs::set_permissions(&vault_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }

        srv.abort();
    }
}
