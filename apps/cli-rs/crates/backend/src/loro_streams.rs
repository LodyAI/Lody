use crate::convex_client::build_async_http_client;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    BackendNetworkPolicy, PortError, PortErrorKind, PortResult, encode_uri_component,
};
use reqwest::StatusCode;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub const BINARY_CONTENT_TYPE: &str = "application/octet-stream";
pub const LORO_STREAMS_BUCKET_ID: &str = "lody";
pub const LORO_STREAMS_E2EE_BUCKET_ID: &str = "lody-ec";
pub const LORO_SESSION_HISTORY_STREAM_SEGMENT: &str = "sh";
const MAX_LORO_STREAMS_RESOURCE_ID_BYTES: usize = 512;

fn is_valid_loro_streams_resource_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_LORO_STREAMS_RESOURCE_ID_BYTES
        && !id.contains('/')
        && !id.contains('\0')
        && !id.contains("..")
}

fn is_valid_loro_streams_space_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphanumeric() || first == b'-') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

fn is_valid_session_history_id_segment(id: &str) -> bool {
    !id.is_empty()
        && id.bytes().all(|b| (0x21..=0x7e).contains(&b))
        && !id.contains(':')
        && !id.contains('/')
        && !id.contains("..")
}

pub fn durable_stream_url(gateway_base_url: &str, stream_id: &str) -> String {
    let base = gateway_base_url.trim_end_matches('/');
    format!("{base}/ds/lody/{}", encode_uri_component(stream_id))
}

/// Builds a validated Durable Streams URL for an explicit `(bucket_id, stream_id)` pair
/// (for example `lody` for plaintext Roost `:sh:` streams or `lody-ec` for encrypted ones).
pub fn durable_stream_url_in_bucket(
    gateway_base_url: &str,
    bucket_id: &str,
    stream_id: &str,
) -> PortResult<String> {
    if !is_valid_loro_streams_resource_id(bucket_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams bucketId: {bucket_id:?}"),
        ));
    }
    if !is_valid_loro_streams_resource_id(stream_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams streamId: {stream_id:?}"),
        ));
    }
    let base = gateway_base_url.trim_end_matches('/');
    Ok(format!(
        "{base}/ds/{}/{}",
        encode_uri_component(bucket_id),
        encode_uri_component(stream_id)
    ))
}

/// Canonical Roost session history stream ID (`{workspaceId}:sh:{sessionId}`).
/// Distinct from `:s:` Loro CRDT session documents (`session_doc_stream_url`).
pub fn session_history_stream_id(workspace_id: &str, session_id: &str) -> PortResult<String> {
    if !is_valid_loro_streams_space_id(workspace_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams workspaceId: {workspace_id:?}"),
        ));
    }
    if !is_valid_session_history_id_segment(session_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams sessionId: {session_id:?}"),
        ));
    }
    let stream_id = format!("{workspace_id}:{LORO_SESSION_HISTORY_STREAM_SEGMENT}:{session_id}");
    if !is_valid_loro_streams_resource_id(&stream_id) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid Loro Streams session history streamId: {stream_id:?}"),
        ));
    }
    Ok(stream_id)
}

pub fn parse_session_history_stream_id(stream_id: &str) -> Option<(&str, &str)> {
    if !is_valid_loro_streams_resource_id(stream_id) {
        return None;
    }
    let mut parts = stream_id.split(':');
    let workspace_id = parts.next()?;
    let segment = parts.next()?;
    let session_id = parts.next()?;
    if parts.next().is_some() || segment != LORO_SESSION_HISTORY_STREAM_SEGMENT {
        return None;
    }
    (is_valid_loro_streams_space_id(workspace_id)
        && is_valid_session_history_id_segment(session_id))
    .then_some((workspace_id, session_id))
}

pub fn is_session_history_stream_id(stream_id: &str) -> bool {
    parse_session_history_stream_id(stream_id).is_some()
}

pub fn session_history_stream_url(
    gateway_base_url: &str,
    bucket_id: &str,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<String> {
    let stream_id = session_history_stream_id(workspace_id, session_id)?;
    durable_stream_url_in_bucket(gateway_base_url, bucket_id, &stream_id)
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
    durable_stream_url(gateway_base_url, &format!("{workspace_id}:mf:{machine_id}"))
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
            .map_err(|e| classify_transport_error("stream PUT failed", e))?;
        if resp.status().is_success() || resp.status() == StatusCode::CONFLICT {
            return Ok(());
        }
        let retry_after = parse_retry_after_ms(resp.headers());
        Err(classify_http_status_error(
            "stream PUT",
            resp.status(),
            "",
            retry_after,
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
            .map_err(|e| classify_transport_error("stream bootstrap failed", e))?;
        if resp.status() == StatusCode::NOT_FOUND {
            lody_telemetry::ResultObserveExt::log_debug_if_err(
                self.ensure_stream(stream_url, token).await,
                "loro_streams.ensure_stream_on_404",
            );
            return Ok(BootstrapResult {
                items: Vec::new(),
                next_offset: "00000000000000000000".to_string(),
            });
        }
        if !resp.status().is_success() {
            let retry_after = parse_retry_after_ms(resp.headers());
            return Err(classify_http_status_error(
                "stream bootstrap",
                resp.status(),
                "",
                retry_after,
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
        let body = resp
            .bytes()
            .await
            .map_err(|e| classify_transport_error("stream bootstrap body", e))?;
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
            .map_err(|e| classify_transport_error("stream POST failed", e))?;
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
                .map_err(|e| classify_transport_error("stream POST retry failed", e))?;
            if retry.status().is_success() {
                return Ok(());
            }
            let retry_after = parse_retry_after_ms(retry.headers());
            return Err(classify_http_status_error(
                "stream POST retry",
                retry.status(),
                "",
                retry_after,
            ));
        }
        if resp.status().is_success() {
            return Ok(());
        }
        let retry_after = parse_retry_after_ms(resp.headers());
        Err(classify_http_status_error(
            "stream POST",
            resp.status(),
            "",
            retry_after,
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
            .map_err(|e| classify_transport_error("ephemeral POST failed", e))?;
        if resp.status().is_success() {
            return Ok(());
        }
        let retry_after = parse_retry_after_ms(resp.headers());
        Err(classify_http_status_error(
            "ephemeral POST",
            resp.status(),
            "",
            retry_after,
        ))
    }

    pub async fn open_sse_once<O, F, Fut>(
        &self,
        sse_url: &str,
        token: &str,
        cancel: &CancellationToken,
        on_open: O,
        mut on_event: F,
    ) -> PortResult<()>
    where
        O: FnOnce(),
        F: FnMut(SseEvent) -> Fut,
        Fut: std::future::Future<Output = PortResult<()>>,
    {
        let req = self
            .sse_http
            .get(sse_url)
            .bearer_auth(token)
            .header(reqwest::header::ACCEPT, "text/event-stream");
        let mut resp = tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            res = req.send() => res.map_err(|e| classify_transport_error("sse connect failed", e))?,
        };
        if !resp.status().is_success() {
            let retry_after = parse_retry_after_ms(resp.headers());
            return Err(classify_http_status_error(
                "sse",
                resp.status(),
                "",
                retry_after,
            ));
        }
        on_open();

        let mut buf: Vec<u8> = Vec::new();
        let mut current_event: Option<String> = None;
        let mut current_data: Vec<String> = Vec::new();

        loop {
            let chunk = tokio::select! {
                _ = cancel.cancelled() => return Ok(()),
                next = resp.chunk() => match next {
                    Ok(Some(c)) => c,
                    Ok(None) => return Ok(()),
                    Err(e) => {
                        return Err(classify_transport_error("sse chunk read failed", e));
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
                        on_event(ev).await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roost_session_history_stream_routing_is_distinct_from_s_doc_streams() {
        let base = "https://streams.invalid/";
        let doc_url = session_doc_stream_url(base, "ws-alpha", "sess-1");
        let sh_plain =
            session_history_stream_url(base, LORO_STREAMS_BUCKET_ID, "ws-alpha", "sess-1")
                .expect("plaintext :sh: url");
        let sh_e2ee =
            session_history_stream_url(base, LORO_STREAMS_E2EE_BUCKET_ID, "ws-alpha", "sess-1")
                .expect("e2ee :sh: url");

        assert_eq!(
            doc_url,
            "https://streams.invalid/ds/lody/ws-alpha%3As%3Asess-1"
        );
        assert_eq!(
            sh_plain,
            "https://streams.invalid/ds/lody/ws-alpha%3Ash%3Asess-1"
        );
        assert_eq!(
            sh_e2ee,
            "https://streams.invalid/ds/lody-ec/ws-alpha%3Ash%3Asess-1"
        );
        assert_ne!(sh_plain, doc_url);

        assert_eq!(
            parse_session_history_stream_id("ws-alpha:sh:sess-1"),
            Some(("ws-alpha", "sess-1"))
        );
        assert!(is_session_history_stream_id("ws-alpha:sh:sess-1"));
        assert!(!is_session_history_stream_id("ws-alpha:s:sess-1"));
        assert!(!is_session_history_stream_id("sh:ws-alpha:sess-1"));

        assert_eq!(
            session_history_stream_id("_bad", "sess-1")
                .expect_err("leading underscore workspaceId must fail")
                .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            session_history_stream_id("ws-alpha", "bad:id")
                .expect_err("colon in sessionId must fail")
                .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            session_history_stream_id("ws-alpha", "bad..id")
                .expect_err("path traversal in sessionId must fail")
                .kind,
            PortErrorKind::InvalidInput
        );
        let long_sid = "x".repeat(512);
        assert_eq!(
            session_history_stream_id("ws-alpha", &long_sid)
                .expect_err("overlong streamId must fail")
                .kind,
            PortErrorKind::InvalidInput
        );
    }
}
