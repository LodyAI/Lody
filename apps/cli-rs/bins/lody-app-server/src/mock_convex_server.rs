#![expect(clippy::disallowed_methods, reason = "test helper task")]
#![allow(dead_code)]

//! Unified loopback HTTP mock server for `lody-app-server` unit tests.
//!
//! Replaces ad-hoc `TcpListener::bind("127.0.0.1:0")` loops with deterministic
//! `Content-Length`-aware HTTP/1.1 framing, request capture, and automatic
//! cancellation on `Drop`.

use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub(crate) struct CapturedHttpRequest {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl CapturedHttpRequest {
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }

    pub(crate) fn json_body(&self) -> Option<Value> {
        serde_json::from_slice(&self.body).ok()
    }

    pub(crate) fn convex_path(&self) -> Option<String> {
        self.json_body()
            .and_then(|v| v.get("path").and_then(Value::as_str).map(str::to_string))
    }

    pub(crate) fn body_str(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

#[derive(Debug, Clone)]
pub(crate) struct MockHttpResponse {
    pub status: u16,
    pub reason: &'static str,
    pub body: String,
}

impl MockHttpResponse {
    pub(crate) fn raw_json(status: u16, reason: &'static str, body: impl Into<String>) -> Self {
        Self {
            status,
            reason,
            body: body.into(),
        }
    }

    pub(crate) fn json(status: u16, reason: &'static str, value: Value) -> Self {
        Self::raw_json(status, reason, value.to_string())
    }

    pub(crate) fn ok_json(value: Value) -> Self {
        Self::json(200, "OK", value)
    }

    pub(crate) fn convex_success(value: Value) -> Self {
        Self::ok_json(json!({ "status": "success", "value": value }))
    }

    pub(crate) fn service_unavailable(body: impl Into<String>) -> Self {
        Self::raw_json(503, "Service Unavailable", body)
    }

    pub(crate) fn internal_error(body: impl Into<String>) -> Self {
        Self::raw_json(500, "Internal Server Error", body)
    }
}

type AsyncHandler = Arc<
    dyn Fn(CapturedHttpRequest) -> Pin<Box<dyn Future<Output = MockHttpResponse> + Send>>
        + Send
        + Sync,
>;

pub(crate) struct MockConvexServer {
    base_url: String,
    requests: Arc<Mutex<Vec<CapturedHttpRequest>>>,
    cancel: CancellationToken,
    accept_task: JoinHandle<()>,
}

impl MockConvexServer {
    pub(crate) async fn start_async<F, Fut>(handler: F) -> Self
    where
        F: Fn(CapturedHttpRequest) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = MockHttpResponse> + Send + 'static,
    {
        let handler: AsyncHandler = Arc::new(move |req| Box::pin(handler(req)));
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind MockConvexServer");
        let addr = listener.local_addr().expect("MockConvexServer local_addr");
        let base_url = format!("http://{addr}");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let requests_srv = Arc::clone(&requests);
        let cancel = CancellationToken::new();
        let cancel_srv = cancel.clone();

        let accept_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel_srv.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut stream, _)) = accepted else { break };
                        let handler = Arc::clone(&handler);
                        let requests_conn = Arc::clone(&requests_srv);
                        let cancel_conn = cancel_srv.clone();
                        tokio::spawn(async move {
                            tokio::select! {
                                _ = cancel_conn.cancelled() => {}
                                _ = handle_connection(&mut stream, handler, requests_conn) => {}
                            }
                        });
                    }
                }
            }
        });

        Self {
            base_url,
            requests,
            cancel,
            accept_task,
        }
    }

    pub(crate) async fn start_sync<F>(handler: F) -> Self
    where
        F: Fn(&CapturedHttpRequest) -> MockHttpResponse + Send + Sync + 'static,
    {
        let handler = Arc::new(handler);
        Self::start_async(move |req| {
            let handler = Arc::clone(&handler);
            async move { handler(&req) }
        })
        .await
    }

    pub(crate) async fn fixed_convex_success(value: Value) -> Self {
        Self::start_sync(move |_| MockHttpResponse::convex_success(value.clone())).await
    }

    pub(crate) async fn from_responses(responses: Vec<MockHttpResponse>) -> Self {
        let queue = Arc::new(Mutex::new(VecDeque::from(responses)));
        Self::start_sync(move |req| {
            queue.lock().pop_front().unwrap_or_else(|| {
                MockHttpResponse::internal_error(
                    json!({
                        "error": "unexpected extra request in MockConvexServer::from_responses",
                        "method": req.method,
                        "path": req.path,
                    })
                    .to_string(),
                )
            })
        })
        .await
    }

    pub(crate) fn url(&self) -> &str {
        &self.base_url
    }

    pub(crate) fn requests(&self) -> Vec<CapturedHttpRequest> {
        self.requests.lock().clone()
    }

    pub(crate) fn request_count(&self) -> usize {
        self.requests.lock().len()
    }
}

impl Drop for MockConvexServer {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.accept_task.abort();
    }
}

async fn handle_connection(
    stream: &mut TcpStream,
    handler: AsyncHandler,
    requests: Arc<Mutex<Vec<CapturedHttpRequest>>>,
) {
    let Some(req) = read_http_request(stream).await else {
        return;
    };
    requests.lock().push(req.clone());
    let resp = handler(req).await;
    let raw = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        resp.status,
        resp.reason,
        resp.body.len(),
        resp.body
    );
    drop(stream.write_all(raw.as_bytes()).await);
}

async fn read_http_request(stream: &mut TcpStream) -> Option<CapturedHttpRequest> {
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_len: usize = 0;

    loop {
        if let Some(end) = header_end
            && raw.len() >= end + content_len
        {
            break;
        }
        let n = stream.read(&mut buf).await.ok()?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
        if header_end.is_none()
            && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
        {
            header_end = Some(pos + 4);
            let header_text = String::from_utf8_lossy(&raw[..pos]);
            for line in header_text.lines().skip(1) {
                if let Some((k, v)) = line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("content-length")
                {
                    content_len = v.trim().parse::<usize>().unwrap_or(0);
                }
            }
        }
    }

    let end = header_end?;
    let header_text = String::from_utf8_lossy(&raw[..end - 4]);
    let mut lines = header_text.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let body_end = (end + content_len).min(raw.len());
    let body = raw[end..body_end].to_vec();

    Some(CapturedHttpRequest {
        method,
        path,
        headers,
        body,
    })
}
