use crate::convex_client::build_async_http_client;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{BackendNetworkPolicy, PortError, PortErrorKind, PortResult};
use reqwest::StatusCode;
use std::fmt::Write as _;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

pub const BINARY_CONTENT_TYPE: &str = "application/octet-stream";

pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if unreserved {
            out.push(*byte as char);
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

pub fn durable_stream_url(gateway_base_url: &str, stream_id: &str) -> String {
    let base = gateway_base_url.trim_end_matches('/');
    format!("{base}/ds/lody/{}", encode_uri_component(stream_id))
}

pub fn meta_stream_url(gateway_base_url: &str, workspace_id: &str) -> String {
    durable_stream_url(gateway_base_url, &format!("{workspace_id}:meta"))
}

pub fn presence_stream_url(gateway_base_url: &str, workspace_id: &str) -> String {
    format!(
        "{}?ephemeral=presence",
        meta_stream_url(gateway_base_url, workspace_id)
    )
}

pub fn machine_monitor_stream_url(gateway_base_url: &str, workspace_id: &str) -> String {
    format!(
        "{}?ephemeral=machine-monitor",
        meta_stream_url(gateway_base_url, workspace_id)
    )
}

pub fn machine_flock_stream_url(
    gateway_base_url: &str,
    workspace_id: &str,
    machine_id: &str,
) -> String {
    durable_stream_url(
        gateway_base_url,
        &format!("{workspace_id}:mf:{machine_id}"),
    )
}

pub fn session_doc_stream_url(
    gateway_base_url: &str,
    workspace_id: &str,
    session_id: &str,
) -> String {
    durable_stream_url(gateway_base_url, &format!("{workspace_id}:s:{session_id}"))
}

pub fn encode_items(items: &[Vec<u8>]) -> Vec<u8> {
    let total: usize = items.iter().map(|i| 4 + i.len()).sum();
    let mut out = Vec::with_capacity(total);
    for item in items {
        let len = u32::try_from(item.len()).unwrap_or(u32::MAX);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(item);
    }
    out
}

pub fn decode_items(payload: &[u8]) -> Vec<Vec<u8>> {
    if payload.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < payload.len() {
        if cursor + 4 > payload.len() {
            return vec![payload.to_vec()];
        }
        let len = u32::from_be_bytes([
            payload[cursor],
            payload[cursor + 1],
            payload[cursor + 2],
            payload[cursor + 3],
        ]) as usize;
        cursor += 4;
        if cursor + len > payload.len() {
            return vec![payload.to_vec()];
        }
        out.push(payload[cursor..cursor + len].to_vec());
        cursor += len;
    }
    out
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn extract_boundary(content_type: &str) -> Option<String> {
    for part in content_type.split(';') {
        let trimmed = part.trim();
        if let Some(rest) = trimmed
            .strip_prefix("boundary=")
            .or_else(|| trimmed.strip_prefix("BOUNDARY="))
        {
            let unquoted = rest.trim().trim_matches('"');
            if !unquoted.is_empty() {
                return Some(unquoted.to_string());
            }
        }
    }
    None
}

pub fn parse_multipart_parts(content_type: &str, body: &[u8]) -> Vec<Vec<u8>> {
    let Some(boundary) = extract_boundary(content_type) else {
        return if body.is_empty() {
            Vec::new()
        } else {
            vec![body.to_vec()]
        };
    };
    let delimiter = format!("--{boundary}").into_bytes();
    let mut positions = Vec::new();
    let mut scan = 0usize;
    while scan < body.len() {
        let Some(rel) = find_subslice(&body[scan..], &delimiter) else {
            break;
        };
        let pos = scan + rel;
        positions.push(pos);
        scan = pos + delimiter.len();
    }
    let mut parts = Vec::new();
    for pair in positions.windows(2) {
        let start = pair[0] + delimiter.len();
        let end = pair[1];
        if start >= end {
            continue;
        }
        let mut segment = &body[start..end];
        if segment.starts_with(b"--") {
            break;
        }
        if let Some(rest) = segment.strip_prefix(b"\r\n") {
            segment = rest;
        } else if let Some(rest) = segment.strip_prefix(b"\n") {
            segment = rest;
        }
        let payload = if let Some(sep) = find_subslice(segment, b"\r\n\r\n") {
            &segment[sep + 4..]
        } else if let Some(sep) = find_subslice(segment, b"\n\n") {
            &segment[sep + 2..]
        } else {
            segment
        };
        let payload = payload
            .strip_suffix(b"\r\n")
            .or_else(|| payload.strip_suffix(b"\n"))
            .unwrap_or(payload);
        if !payload.is_empty() {
            parts.push(payload.to_vec());
        }
    }
    parts
}

#[derive(Debug, Clone)]
pub struct BootstrapResult {
    pub items: Vec<Vec<u8>>,
    pub next_offset: String,
}

#[derive(Debug, Clone)]
pub struct SseEvent {
    pub event_type: String,
    pub data: String,
}

impl SseEvent {
    pub fn decode_base64(&self) -> Option<Vec<u8>> {
        let trimmed = self.data.trim();
        if trimmed.is_empty() {
            return Some(Vec::new());
        }
        STANDARD.decode(trimmed).ok()
    }
}

#[derive(Clone)]
pub struct StreamsHttpClient {
    short_http: reqwest::Client,
    sse_http: reqwest::Client,
}

impl StreamsHttpClient {
    pub fn new(network: &BackendNetworkPolicy) -> PortResult<Self> {
        let short_http = build_async_http_client(network, Some(Duration::from_secs(20)))?;
        let sse_http = build_async_http_client(network, None)?;
        Ok(Self {
            short_http,
            sse_http,
        })
    }

    pub async fn ensure_stream(&self, stream_url: &str, token: &str) -> PortResult<()> {
        let resp = self
            .short_http
            .put(stream_url)
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_TYPE, BINARY_CONTENT_TYPE)
            .body(Vec::<u8>::new())
            .send()
            .await
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("stream PUT failed: {e}"),
                )
            })?;
        if resp.status().is_success() || resp.status() == StatusCode::CONFLICT {
            return Ok(());
        }
        Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("stream PUT HTTP {}", resp.status()),
        ))
    }

    pub async fn bootstrap_stream(
        &self,
        stream_url: &str,
        token: &str,
    ) -> PortResult<BootstrapResult> {
        let boot_url = format!("{stream_url}/bootstrap");
        let resp = self
            .short_http
            .get(&boot_url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("stream bootstrap failed: {e}"),
                )
            })?;
        if resp.status() == StatusCode::NOT_FOUND {
            let _ = self.ensure_stream(stream_url, token).await;
            return Ok(BootstrapResult {
                items: Vec::new(),
                next_offset: "00000000000000000000".to_string(),
            });
        }
        if !resp.status().is_success() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("stream bootstrap HTTP {}", resp.status()),
            ));
        }
        let next_offset = resp
            .headers()
            .get("Stream-Next-Offset")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "00000000000000000000".to_string());
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let body = resp.bytes().await.map_err(|e| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("stream bootstrap body: {e}"),
            )
        })?;
        let parts = parse_multipart_parts(&content_type, &body);
        let mut items = Vec::new();
        for part in parts {
            items.extend(decode_items(&part));
        }
        Ok(BootstrapResult { items, next_offset })
    }

    pub async fn append_items(
        &self,
        stream_url: &str,
        token: &str,
        items: &[Vec<u8>],
    ) -> PortResult<()> {
        if items.is_empty() {
            return Ok(());
        }
        let framed = encode_items(items);
        let resp = self
            .short_http
            .post(stream_url)
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_TYPE, BINARY_CONTENT_TYPE)
            .body(framed.clone())
            .send()
            .await
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("stream POST failed: {e}"),
                )
            })?;
        if resp.status() == StatusCode::NOT_FOUND {
            self.ensure_stream(stream_url, token).await?;
            let retry = self
                .short_http
                .post(stream_url)
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, BINARY_CONTENT_TYPE)
                .body(framed)
                .send()
                .await
                .map_err(|e| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        format!("stream POST retry failed: {e}"),
                    )
                })?;
            if retry.status().is_success() {
                return Ok(());
            }
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("stream POST retry HTTP {}", retry.status()),
            ));
        }
        if resp.status().is_success() {
            return Ok(());
        }
        Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("stream POST HTTP {}", resp.status()),
        ))
    }

    pub async fn post_raw(&self, stream_url: &str, token: &str, bytes: Vec<u8>) -> PortResult<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        let resp = self
            .short_http
            .post(stream_url)
            .bearer_auth(token)
            .header(reqwest::header::CONTENT_TYPE, BINARY_CONTENT_TYPE)
            .body(bytes)
            .send()
            .await
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("ephemeral POST failed: {e}"),
                )
            })?;
        if resp.status().is_success() {
            return Ok(());
        }
        Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("ephemeral POST HTTP {}", resp.status()),
        ))
    }

    pub async fn open_sse_once<F, Fut>(
        &self,
        sse_url: &str,
        token: &str,
        shutdown: &Arc<Notify>,
        mut on_event: F,
    ) -> PortResult<()>
    where
        F: FnMut(SseEvent) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        let req = self
            .sse_http
            .get(sse_url)
            .bearer_auth(token)
            .header(reqwest::header::ACCEPT, "text/event-stream");
        let mut resp = tokio::select! {
            _ = shutdown.notified() => return Ok(()),
            res = req.send() => res.map_err(|e| {
                PortError::new(PortErrorKind::Unavailable, format!("sse connect failed: {e}"))
            })?,
        };
        if !resp.status().is_success() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("sse HTTP {}", resp.status()),
            ));
        }

        let mut buf: Vec<u8> = Vec::new();
        let mut current_event: Option<String> = None;
        let mut current_data: Vec<String> = Vec::new();

        loop {
            let chunk = tokio::select! {
                _ = shutdown.notified() => return Ok(()),
                next = resp.chunk() => match next {
                    Ok(Some(c)) => c,
                    Ok(None) => return Ok(()),
                    Err(e) => {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            format!("sse chunk read failed: {e}"),
                        ));
                    }
                }
            };
            buf.extend_from_slice(&chunk);
            while let Some(nl_pos) = buf.iter().position(|&b| b == b'\n') {
                let mut line_bytes = buf.drain(..=nl_pos).collect::<Vec<u8>>();
                if line_bytes.ends_with(b"\n") {
                    line_bytes.pop();
                }
                if line_bytes.ends_with(b"\r") {
                    line_bytes.pop();
                }
                let line = String::from_utf8_lossy(&line_bytes);
                if line.is_empty() {
                    if current_event.is_some() || !current_data.is_empty() {
                        let ev = SseEvent {
                            event_type: current_event
                                .take()
                                .unwrap_or_else(|| "message".to_string()),
                            data: current_data.join("\n"),
                        };
                        current_data.clear();
                        on_event(ev).await;
                    }
                    continue;
                }
                if line.starts_with(':') {
                    continue;
                }
                if let Some(rest) = line.strip_prefix("event:") {
                    current_event = Some(rest.trim().to_string());
                } else if let Some(rest) = line.strip_prefix("data:") {
                    let trimmed = rest.strip_prefix(' ').unwrap_or(rest);
                    current_data.push(trimmed.to_string());
                }
            }
        }
    }
}
