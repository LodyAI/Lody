//! Loopback HTTP credential broker and endpoint verifier for Codex `api-key` + custom
//! `baseUrl` profiles, matching `apps/cli/src/agent/codex-credential-broker.ts`.
//!
//! Keeps the real upstream API key out of the Codex child process environment by
//! issuing a per-launch random capability token (`LODY_CODEX_API_KEY`) and streaming
//! only allowlisted `/responses`, `/responses/compact`, and `/models` requests with
//! redirects disabled.

use super::codex_store::normalize_codex_endpoint;
use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use futures_util::stream;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::net::TcpListener;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

const ALLOWED_FORWARDED_REQUEST_HEADERS: &[&str] = &[
    "accept",
    "content-encoding",
    "openai-beta",
    "originator",
    "session-id",
    "thread-id",
    "user-agent",
    "x-client-request-id",
    "x-codex-beta-features",
    "x-codex-turn-state",
    "x-codex-window-id",
];

const ALLOWED_FORWARDED_RESPONSE_HEADERS: &[&str] =
    &["x-codex-turn-state", "x-request-id", "openai-processing-ms"];

const MAX_HEADER_COUNT: usize = 32;
const MAX_HEADER_VALUE_LEN: usize = 4096;
const MAX_REQUEST_BODY_BYTES: usize = 16 * 1024 * 1024;
const REQUEST_BODY_READ_TIMEOUT: Duration = Duration::from_secs(120);
const UPSTREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const CODEX_MODELS_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(4);
const CODEX_VERIFY_MAX_BODY_BYTES: usize = 262_144;
const CODEX_VERIFY_MAX_CANDIDATE_MODELS: usize = 4;
const CODEX_VERIFY_FALLBACK_MODELS: &[&str] = &["gpt-5.4"];

#[derive(Clone)]
struct BrokerState {
    client: reqwest::Client,
    upstream: Arc<str>,
    expected_auth: Arc<Zeroizing<String>>,
    api_key: Arc<Zeroizing<String>>,
    shutdown: CancellationToken,
}

pub struct CodexCredentialBroker {
    pub base_url: String,
    pub capability: Zeroizing<String>,
    shutdown: CancellationToken,
    thread: Option<JoinHandle<()>>,
}

impl CodexCredentialBroker {
    pub fn start(upstream_base_url: &str, api_key: &str) -> PortResult<Self> {
        let upstream = normalize_codex_endpoint(upstream_base_url)?;
        let mut raw_token = [0u8; 32];
        let u1 = uuid::Uuid::new_v4();
        let u2 = uuid::Uuid::new_v4();
        raw_token[..16].copy_from_slice(u1.as_bytes());
        raw_token[16..].copy_from_slice(u2.as_bytes());
        let capability =
            Zeroizing::new(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw_token));

        let std_listener = TcpListener::bind("127.0.0.1:0").map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "Codex endpoint bridge could not start",
            )
        })?;
        let addr = std_listener.local_addr().map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "Codex endpoint bridge could not start",
            )
        })?;
        std_listener.set_nonblocking(true).map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "Codex endpoint bridge could not start",
            )
        })?;

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(UPSTREAM_CONNECT_TIMEOUT)
            .build()
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Internal,
                    "Codex endpoint bridge could not start",
                )
            })?;

        let shutdown = CancellationToken::new();
        let state = BrokerState {
            client,
            upstream: Arc::from(upstream),
            expected_auth: Arc::new(Zeroizing::new(format!("Bearer {}", capability.as_str()))),
            api_key: Arc::new(Zeroizing::new(api_key.to_string())),
            shutdown: shutdown.clone(),
        };

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Internal,
                    "Codex endpoint bridge could not start",
                )
            })?;

        let shutdown_bg = shutdown.clone();
        let thread = std::thread::Builder::new()
            .name("codex-cred-broker".to_string())
            .spawn(move || {
                rt.block_on(async move {
                    let Ok(listener) = tokio::net::TcpListener::from_std(std_listener) else {
                        return;
                    };
                    let app = Router::new()
                        .fallback(handle_broker_request)
                        .with_state(state);
                    tokio::select! {
                        res = axum::serve(listener, app) => {
                            drop(res);
                        }
                        () = shutdown_bg.cancelled() => {}
                    }
                });
                rt.shutdown_timeout(Duration::from_millis(200));
            })
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Internal,
                    "Codex endpoint bridge could not start",
                )
            })?;

        Ok(Self {
            base_url: format!("http://127.0.0.1:{}", addr.port()),
            capability,
            shutdown,
            thread: Some(thread),
        })
    }

    pub fn close(&mut self) {
        self.shutdown.cancel();
        if let Some(handle) = self.thread.take() {
            drop(handle.join());
        }
    }
}

impl Drop for CodexCredentialBroker {
    fn drop(&mut self) {
        self.close();
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_allowed_path(method: &Method, path_and_query: &str) -> bool {
    if method == Method::POST {
        return matches!(path_and_query, "/responses" | "/responses/compact");
    }
    if method == Method::GET {
        if path_and_query == "/models" {
            return true;
        }
        if let Some(ver) = path_and_query.strip_prefix("/models?client_version=") {
            return !ver.is_empty()
                && ver.len() <= 64
                && ver
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        }
    }
    false
}

fn broker_json_error(status: StatusCode, code: &str, message: &str) -> Response {
    let body = json!({ "error": { "code": code, "message": message } }).to_string();
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static("content-type"),
        HeaderValue::from_static("application/json"),
    );
    headers.insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-store"),
    );
    (status, headers, body).into_response()
}

async fn handle_broker_request(State(state): State<BrokerState>, req: Request<Body>) -> Response {
    let (parts, body) = req.into_parts();
    if parts.headers.len() > MAX_HEADER_COUNT {
        return StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE.into_response();
    }
    let auth_bytes = parts
        .headers
        .get("authorization")
        .map(HeaderValue::as_bytes)
        .unwrap_or(&[]);
    if !constant_time_eq(auth_bytes, state.expected_auth.as_bytes()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let path_and_query = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("");
    if !is_allowed_path(&parts.method, path_and_query) {
        return StatusCode::NOT_FOUND.into_response();
    }

    let mut forwarded_headers = Vec::new();
    for &name in ALLOWED_FORWARDED_REQUEST_HEADERS {
        if let Some(val) = parts.headers.get(name).and_then(|v| v.to_str().ok())
            && val.len() <= MAX_HEADER_VALUE_LEN
        {
            forwarded_headers.push((name, val.to_string()));
        }
    }

    let req_bytes = if parts.method == Method::POST {
        let read_fut = axum::body::to_bytes(body, MAX_REQUEST_BODY_BYTES);
        let collected = tokio::select! {
            () = state.shutdown.cancelled() => {
                return broker_json_error(
                    StatusCode::BAD_GATEWAY,
                    "upstream_request_failed",
                    "Codex endpoint request failed",
                );
            }
            res = tokio::time::timeout(REQUEST_BODY_READ_TIMEOUT, read_fut) => res,
        };
        match collected {
            Ok(Ok(bytes)) => Some(bytes),
            Ok(Err(_)) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
            Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
        }
    } else {
        None
    };

    let url = format!("{}{}", state.upstream, path_and_query);
    let mut upstream_req = if parts.method == Method::POST {
        state
            .client
            .post(&url)
            .header("content-type", "application/json")
    } else {
        state.client.get(&url)
    };
    upstream_req = upstream_req.header(
        "authorization",
        format!("Bearer {}", state.api_key.as_str()),
    );
    for (k, v) in forwarded_headers {
        upstream_req = upstream_req.header(k, v);
    }
    if let Some(bytes) = req_bytes {
        upstream_req = upstream_req.body(bytes);
    }

    let resp = tokio::select! {
        () = state.shutdown.cancelled() => {
            return broker_json_error(
                StatusCode::BAD_GATEWAY,
                "upstream_request_failed",
                "Codex endpoint request failed",
            );
        }
        res = upstream_req.send() => match res {
            Ok(resp) => resp,
            Err(_) => {
                return broker_json_error(
                    StatusCode::BAD_GATEWAY,
                    "upstream_request_failed",
                    "Codex endpoint request failed",
                );
            }
        }
    };

    let status_u16 = resp.status().as_u16();
    if (300..400).contains(&status_u16) {
        return broker_json_error(
            StatusCode::BAD_GATEWAY,
            "redirect_not_allowed",
            "Codex endpoint redirected the request",
        );
    }
    if !(200..300).contains(&status_u16) {
        let out_status = if (400..600).contains(&status_u16) {
            StatusCode::from_u16(status_u16).unwrap_or(StatusCode::BAD_GATEWAY)
        } else {
            StatusCode::BAD_GATEWAY
        };
        return broker_json_error(
            out_status,
            "upstream_rejected",
            "Codex endpoint rejected the request",
        );
    }

    let mut out_headers = HeaderMap::new();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| HeaderValue::from_str(s).ok())
        .unwrap_or_else(|| HeaderValue::from_static("application/json"));
    out_headers.insert(HeaderName::from_static("content-type"), content_type);
    out_headers.insert(
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("no-store"),
    );
    for &name in ALLOWED_FORWARDED_RESPONSE_HEADERS {
        if let Some(val) = resp.headers().get(name).and_then(|v| v.to_str().ok())
            && val.len() <= MAX_HEADER_VALUE_LEN
            && let Ok(hv) = HeaderValue::from_str(val)
        {
            out_headers.insert(HeaderName::from_static(name), hv);
        }
    }

    let status = StatusCode::from_u16(status_u16).unwrap_or(StatusCode::OK);
    let shutdown = state.shutdown.clone();
    let byte_stream = stream::unfold((resp, shutdown), |(mut resp, shutdown)| async move {
        tokio::select! {
            () = shutdown.cancelled() => None,
            next = resp.chunk() => match next {
                Ok(Some(chunk)) => Some((Ok::<_, std::io::Error>(chunk), (resp, shutdown))),
                Ok(None) => None,
                Err(err) => Some((Err(std::io::Error::other(err)), (resp, shutdown))),
            }
        }
    });

    (status, out_headers, Body::from_stream(byte_stream)).into_response()
}

fn normalize_unique_models(models: &[String]) -> Vec<String> {
    let mut unique = Vec::new();
    let mut seen = BTreeSet::new();
    for raw in models {
        let base = match raw.rfind('[') {
            Some(idx) if raw.ends_with(']') => &raw[..idx],
            _ => raw.as_str(),
        };
        let normalized = base.trim();
        if normalized.is_empty() || !seen.insert(normalized.to_string()) {
            continue;
        }
        unique.push(normalized.to_string());
    }
    unique
}

fn parse_endpoint_model_ids(raw: &Value) -> Vec<String> {
    let Some(obj) = raw.as_object() else {
        return Vec::new();
    };
    let mut ids = Vec::new();
    if let Some(arr) = obj.get("data").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                ids.push(id.to_string());
            }
        }
    }
    if let Some(arr) = obj.get("models").and_then(Value::as_array) {
        for item in arr {
            let id = item
                .get("slug")
                .or_else(|| item.get("id"))
                .or_else(|| item.get("model"))
                .and_then(Value::as_str);
            if let Some(id) = id {
                ids.push(id.to_string());
            }
        }
    }
    normalize_unique_models(&ids)
}

fn is_non_responses_model(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    for prefix in [
        "whisper",
        "tts",
        "dall-e",
        "text-embedding",
        "omni-moderation",
        "babbage",
        "davinci",
        "sora",
        "gpt-image",
        "gpt-audio",
    ] {
        if lower.starts_with(prefix) {
            return true;
        }
    }
    for token in [
        "-embedding",
        "-transcribe",
        "-tts",
        "-realtime",
        "-image",
        "-audio",
        "-moderation",
    ] {
        if lower.contains(token) {
            return true;
        }
    }
    false
}

fn is_preferred_endpoint_model(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    if lower.contains("codex") {
        return true;
    }
    let stripped = lower.strip_prefix("openai/").unwrap_or(&lower);
    stripped.starts_with("gpt-4")
        || stripped.starts_with("gpt-5")
        || stripped.starts_with("gpt-6")
        || (stripped.starts_with('o')
            && stripped
                .as_bytes()
                .get(1)
                .is_some_and(|b| matches!(b, b'1'..=b'9')))
}

fn select_codex_verification_models(
    advertised_models: &[String],
    endpoint_models: &[String],
) -> Vec<String> {
    let advertised = normalize_unique_models(advertised_models);
    let endpoint = normalize_unique_models(endpoint_models);
    if !endpoint.is_empty() {
        let endpoint_set: BTreeSet<&str> = endpoint.iter().map(String::as_str).collect();
        let intersection: Vec<String> = advertised
            .iter()
            .filter(|m| endpoint_set.contains(m.as_str()))
            .cloned()
            .collect();
        let filtered: Vec<String> = endpoint
            .iter()
            .filter(|m| !is_non_responses_model(m))
            .cloned()
            .collect();
        let pool = if filtered.is_empty() {
            &endpoint
        } else {
            &filtered
        };
        let preferred: Vec<String> = pool
            .iter()
            .filter(|m| is_preferred_endpoint_model(m))
            .cloned()
            .collect();
        let rest: Vec<String> = pool
            .iter()
            .filter(|m| !is_preferred_endpoint_model(m))
            .cloned()
            .collect();
        let mut combined = Vec::new();
        combined.extend(intersection);
        combined.extend(preferred);
        combined.extend(rest);
        combined.extend(advertised);
        let mut out = normalize_unique_models(&combined);
        out.truncate(CODEX_VERIFY_MAX_CANDIDATE_MODELS);
        return out;
    }
    let mut candidates = Vec::new();
    if let Some(first) = advertised.first() {
        candidates.push(first.clone());
    }
    if advertised.len() > 1
        && let Some(last) = advertised.last()
    {
        candidates.push(last.clone());
    }
    if advertised.len() > 2 {
        candidates.push(advertised[advertised.len() / 2].clone());
    }
    for &fallback in CODEX_VERIFY_FALLBACK_MODELS {
        candidates.push(fallback.to_string());
    }
    let mut out = normalize_unique_models(&candidates);
    out.truncate(CODEX_VERIFY_MAX_CANDIDATE_MODELS);
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SseState {
    Pending { saw_completed_output: bool },
    Verified,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BodyOutcome {
    Verified,
    Rejected,
    InvalidFormat,
}

fn is_failed_record(obj: &serde_json::Map<String, Value>) -> bool {
    let has_error = obj.get("error").is_some_and(|v| !v.is_null());
    let failed_status = obj
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|s| matches!(s, "failed" | "cancelled"));
    has_error || failed_status
}

fn is_failed_payload(obj: &serde_json::Map<String, Value>) -> bool {
    if is_failed_record(obj) {
        return true;
    }
    obj.get("response")
        .and_then(Value::as_object)
        .is_some_and(is_failed_record)
}

fn is_valid_response_object(val: &Value, require_output: bool) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    if is_failed_record(obj) {
        return false;
    }
    let has_id = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    let is_response = obj.get("object").and_then(Value::as_str) == Some("response");
    if !require_output {
        return is_response || has_id;
    }
    let valid_type = is_response || (has_id && obj.get("status").and_then(Value::as_str).is_some());
    valid_type && obj.get("output").and_then(Value::as_array).is_some()
}

fn is_completed_output_event(event_type: &str, obj: &serde_json::Map<String, Value>) -> bool {
    match event_type {
        "response.output_item.done" => obj
            .get("item")
            .and_then(Value::as_object)
            .is_some_and(|item| !is_failed_record(item)),
        "response.output_text.delta" => obj
            .get("delta")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty()),
        "response.output_text.done" => obj
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty()),
        "response.content_part.done" => obj.get("part").and_then(Value::as_object).is_some(),
        _ => false,
    }
}

fn reduce_sse_block(state: SseState, block: &str) -> SseState {
    let SseState::Pending {
        saw_completed_output,
    } = state
    else {
        return state;
    };
    let mut event_name = "";
    let mut data_lines = Vec::new();
    for line in block.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() || trimmed.starts_with(':') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("event:") {
            event_name = rest.trim();
        } else if let Some(rest) = trimmed.strip_prefix("data:") {
            data_lines.push(rest.trim_start());
        }
    }
    let data = data_lines.join("\n");
    let data = data.trim();
    if data.is_empty() || data == "[DONE]" {
        return state;
    }
    let Ok(parsed) = serde_json::from_str::<Value>(data) else {
        return state;
    };
    let Some(obj) = parsed.as_object() else {
        return state;
    };
    let ev_type = obj
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or(event_name);
    if ev_type == "error" || ev_type == "response.failed" || is_failed_payload(obj) {
        return SseState::Rejected;
    }
    if is_completed_output_event(ev_type, obj) {
        return SseState::Pending {
            saw_completed_output: true,
        };
    }
    if matches!(
        ev_type,
        "response.completed" | "response.incomplete" | "response.done"
    ) {
        let payload = obj
            .get("response")
            .filter(|v| v.is_object())
            .unwrap_or(&parsed);
        if is_valid_response_object(payload, true)
            || (saw_completed_output && is_valid_response_object(payload, false))
        {
            return SseState::Verified;
        }
    }
    state
}

async fn read_bounded_text(mut resp: reqwest::Response, max_bytes: usize) -> PortResult<String> {
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| {
        PortError::new(
            PortErrorKind::Unavailable,
            "Codex endpoint could not verify this API Key (could not reach endpoint)",
        )
    })? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Codex verification response is too large",
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn validate_verification_response(mut resp: reqwest::Response) -> PortResult<BodyOutcome> {
    let is_sse = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));
    if is_sse {
        let mut state = SseState::Pending {
            saw_completed_output: false,
        };
        let mut buffer = String::new();
        let mut total_bytes = 0usize;
        while let Some(chunk) = resp.chunk().await.map_err(|_| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Codex endpoint could not verify this API Key (could not reach endpoint)",
            )
        })? {
            total_bytes = total_bytes.saturating_add(chunk.len());
            if total_bytes > CODEX_VERIFY_MAX_BODY_BYTES {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "Codex verification response is too large",
                ));
            }
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(pos) = buffer.find("\n\n").or_else(|| buffer.find("\r\n\r\n")) {
                let delim_len = if buffer[pos..].starts_with("\r\n\r\n") {
                    4
                } else {
                    2
                };
                let block = buffer[..pos].to_string();
                buffer.drain(..pos + delim_len);
                state = reduce_sse_block(state, &block);
                if !matches!(state, SseState::Pending { .. }) {
                    return Ok(match state {
                        SseState::Verified => BodyOutcome::Verified,
                        SseState::Rejected => BodyOutcome::Rejected,
                        SseState::Pending { .. } => BodyOutcome::InvalidFormat,
                    });
                }
            }
        }
        if matches!(state, SseState::Pending { .. }) && !buffer.trim().is_empty() {
            state = reduce_sse_block(state, &buffer);
        }
        return Ok(match state {
            SseState::Verified => BodyOutcome::Verified,
            SseState::Rejected => BodyOutcome::Rejected,
            SseState::Pending { .. } => BodyOutcome::InvalidFormat,
        });
    }

    let text = read_bounded_text(resp, CODEX_VERIFY_MAX_BODY_BYTES).await?;
    if let Ok(val) = serde_json::from_str::<Value>(&text) {
        if val.as_object().is_some_and(is_failed_payload) {
            return Ok(BodyOutcome::Rejected);
        }
        return Ok(if is_valid_response_object(&val, true) {
            BodyOutcome::Verified
        } else {
            BodyOutcome::InvalidFormat
        });
    }
    if text.lines().any(|l| l.starts_with("data:")) {
        let mut state = SseState::Pending {
            saw_completed_output: false,
        };
        for block in text.split("\n\n") {
            if !block.trim().is_empty() {
                state = reduce_sse_block(state, block);
                if !matches!(state, SseState::Pending { .. }) {
                    break;
                }
            }
        }
        return Ok(match state {
            SseState::Verified => BodyOutcome::Verified,
            SseState::Rejected => BodyOutcome::Rejected,
            SseState::Pending { .. } => BodyOutcome::InvalidFormat,
        });
    }
    Ok(BodyOutcome::InvalidFormat)
}

fn format_verification_error(status: Option<u16>, broker_code: Option<&str>) -> PortError {
    let msg = match (broker_code, status) {
        (Some("redirect_not_allowed"), _) => {
            "Codex endpoint could not verify this API Key (endpoint redirected the request; use the final Base URL)".to_string()
        }
        (Some("upstream_request_failed"), _) => {
            "Codex endpoint could not verify this API Key (could not reach endpoint)".to_string()
        }
        (_, Some(429)) => {
            "Codex endpoint could not verify this API Key (HTTP 429 — rate limited)".to_string()
        }
        (_, Some(404)) => {
            "Codex endpoint could not verify this API Key (HTTP 404 — check the Base URL and supported models)".to_string()
        }
        (_, Some(code)) => {
            format!("Codex endpoint could not verify this API Key (HTTP {code})")
        }
        (_, None) => "Codex endpoint could not verify this API Key".to_string(),
    };
    PortError::new(PortErrorKind::Forbidden, msg)
}

/// Verifies a candidate Codex API key with a tools-free synthetic `/responses` request
/// through the loopback credential broker, matching TS `verifyCodexApiKeyEndpoint`.
pub fn verify_codex_api_key_endpoint(
    base_url: &str,
    api_key: &str,
    advertised_models: &[String],
) -> PortResult<()> {
    let mut broker = CodexCredentialBroker::start(base_url, api_key)?;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "Codex endpoint verification runtime failed",
            )
        })?;
    let res = rt.block_on(async {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Internal,
                    "Codex endpoint verification client failed",
                )
            })?;
        let auth = format!("Bearer {}", broker.capability.as_str());

        let mut endpoint_models = Vec::new();
        let models_fut = async {
            let resp = client
                .get(format!("{}/models", broker.base_url))
                .header("authorization", &auth)
                .header("originator", "codex_cli_rs")
                .header("accept", "application/json")
                .send()
                .await
                .ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let text = read_bounded_text(resp, CODEX_VERIFY_MAX_BODY_BYTES)
                .await
                .ok()?;
            serde_json::from_str::<Value>(&text).ok()
        };
        if let Ok(Some(val)) =
            tokio::time::timeout(CODEX_MODELS_DISCOVERY_TIMEOUT, models_fut).await
        {
            endpoint_models = parse_endpoint_model_ids(&val);
        }

        let candidates = select_codex_verification_models(advertised_models, &endpoint_models);
        if candidates.is_empty() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Codex endpoint did not advertise a model",
            ));
        }

        let mut last_status = None;
        let mut last_code: Option<String> = None;
        for (idx, model) in candidates.iter().enumerate() {
            let body = json!({
                "model": model,
                "instructions": "Reply with OK only.",
                "input": [{
                    "type": "message",
                    "role": "user",
                    "content": [{ "type": "input_text", "text": "Reply with OK only." }]
                }],
                "tools": [],
                "store": false,
                "stream": true
            });
            let resp = client
                .post(format!("{}/responses", broker.base_url))
                .header("authorization", &auth)
                .header("originator", "codex_cli_rs")
                .header("content-type", "application/json")
                .header("accept", "text/event-stream, application/json")
                .json(&body)
                .send()
                .await
                .map_err(|_| format_verification_error(None, Some("upstream_request_failed")))?;

            if resp.status().is_success() {
                match validate_verification_response(resp).await? {
                    BodyOutcome::Verified => return Ok(()),
                    BodyOutcome::InvalidFormat => {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "Codex endpoint did not return a Responses result",
                        ));
                    }
                    BodyOutcome::Rejected => {
                        last_status = None;
                        last_code = None;
                        continue;
                    }
                }
            }

            let status = resp.status().as_u16();
            let broker_code = read_bounded_text(resp, 4096)
                .await
                .ok()
                .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                .and_then(|v| {
                    v.get("error")
                        .and_then(|e| e.get("code"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                });
            let retryable = matches!(status, 400 | 404 | 422) && idx + 1 < candidates.len();
            if !retryable {
                return Err(format_verification_error(
                    Some(status),
                    broker_code.as_deref(),
                ));
            }
            last_status = Some(status);
            last_code = broker_code;
        }
        Err(format_verification_error(last_status, last_code.as_deref()))
    });
    broker.close();
    res
}
