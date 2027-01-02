use crate::convex_client::build_async_http_client;
use crate::{classify_http_status_error, classify_transport_error, parse_retry_after_ms};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    BackendNetworkPolicy, ErrorCode, ErrorDisposition, PortError, PortErrorKind, PortResult,
    encode_uri_component,
};
use reqwest::StatusCode;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub const BINARY_CONTENT_TYPE: &str = "application/octet-stream";
pub const LORO_STREAMS_BUCKET_ID: &str = "lody";
pub const LORO_STREAMS_E2EE_BUCKET_ID: &str = "lody-ec";

/// Validates that an `e2eeContent:contentStreamsToken` JSON reply targets
/// [`LORO_STREAMS_E2EE_BUCKET_ID`] (`"lody-ec"`), failing closed with
/// [`PortErrorKind::Forbidden`] when `bucketId` is missing, non-string, or any other bucket.
pub fn validate_e2ee_content_bucket_value(reply: &serde_json::Value) -> PortResult<()> {
    if reply.get("bucketId").and_then(serde_json::Value::as_str)
        != Some(LORO_STREAMS_E2EE_BUCKET_ID)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "invalid encrypted content bucket",
        ));
    }
    Ok(())
}
pub const LORO_SESSION_HISTORY_STREAM_SEGMENT: &str = "sh";
const MAX_LORO_STREAMS_RESOURCE_ID_BYTES: usize = 512;
/// Server heartbeat cadence on Loro Streams SSE connections (`15s`).
pub const SSE_HEARTBEAT_INTERVAL_MS: u64 = 15_000;
/// Default SSE idle watchdog threshold aligned with upstream `loro-streams-client`'s
/// `MIN_SSE_IDLE_TIMEOUT_MS` (`45s` = three missed `15s` heartbeats).
pub const MIN_SSE_IDLE_TIMEOUT_MS: u64 = 45_000;
/// Default deadline for receiving initial SSE HTTP response headers (`20s`).
pub const DEFAULT_SSE_HEADER_TIMEOUT_MS: u64 = 20_000;

pub(crate) fn is_valid_loro_streams_resource_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_LORO_STREAMS_RESOURCE_ID_BYTES
        && !id.contains('/')
        && !id.contains('\0')
        && !id.contains("..")
}

pub(crate) fn is_valid_loro_streams_space_id(id: &str) -> bool {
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

pub fn meta_stream_url_in_bucket(
    gateway_base_url: &str,
    bucket_id: &str,
    workspace_id: &str,
) -> PortResult<String> {
    durable_stream_url_in_bucket(gateway_base_url, bucket_id, &format!("{workspace_id}:meta"))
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

/// Extracts an authenticated gateway server timestamp (epoch milliseconds) from HTTP response headers
/// (`Stream-Server-Time-Ms`, `X-Lody-Server-Time-Ms`, or RFC 7231 IMF-fixdate `Date`).
pub fn parse_http_server_time_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    for name in ["Stream-Server-Time-Ms", "X-Lody-Server-Time-Ms"] {
        if let Some(raw) = headers.get(name).and_then(|v| v.to_str().ok())
            && let Ok(ms) = raw.trim().parse::<u64>()
            && ms > 0
        {
            return Some(ms);
        }
    }
    let date_raw = headers
        .get(reqwest::header::DATE)
        .and_then(|v| v.to_str().ok())?;
    parse_imf_fixdate_epoch_ms(date_raw)
}

fn parse_imf_fixdate_epoch_ms(raw: &str) -> Option<u64> {
    // Expected format: "Wed, 21 Oct 2015 07:28:00 GMT"
    let trimmed = raw.trim();
    let (_, rest) = trimmed.split_once(',')?;
    let mut parts = rest.split_whitespace();
    let day: u32 = parts.next()?.parse().ok()?;
    let month: u32 = match parts.next()? {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year: i64 = parts.next()?.parse().ok()?;
    let time_str = parts.next()?;
    let tz = parts.next()?;
    if !matches!(tz, "GMT" | "UTC") || parts.next().is_some() {
        return None;
    }
    let mut t = time_str.split(':');
    let hour: u64 = t.next()?.parse().ok()?;
    let min: u64 = t.next()?.parse().ok()?;
    let sec: u64 = t.next()?.parse().ok()?;
    if t.next().is_some()
        || !(1..=31).contains(&day)
        || !(1970..=9999).contains(&year)
        || hour > 23
        || min > 59
        || sec > 60
    {
        return None;
    }
    // Howard Hinnant's civil-from-days inverse (epoch = 1970-01-01).
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    if days < 0 {
        return None;
    }
    let total_secs = (days as u64)
        .checked_mul(86_400)?
        .checked_add(hour * 3_600 + min * 60 + sec)?;
    total_secs.checked_mul(1_000)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SseOutcome {
    Closed,
    StreamGone,
}

#[derive(Debug, Clone)]
pub struct SseEvent {
    pub event_type: String,
    pub data: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SseOpenMetadata {
    pub server_time_ms: Option<u64>,
    pub stream_tail_offset: Option<String>,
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
    sse_idle_timeout: Duration,
    sse_header_timeout: Duration,
}

impl StreamsHttpClient {
    pub fn new(network: &BackendNetworkPolicy) -> PortResult<Self> {
        let short_http = build_async_http_client(network, Some(Duration::from_secs(20)))?;
        let sse_http = build_async_http_client(network, None)?;
        let connect_ms = network
            .connect_timeout_ms
            .unwrap_or(10_000)
            .clamp(500, 60_000);
        Ok(Self {
            short_http,
            sse_http,
            sse_idle_timeout: Duration::from_millis(connect_ms.max(MIN_SSE_IDLE_TIMEOUT_MS)),
            sse_header_timeout: Duration::from_millis(
                connect_ms.max(DEFAULT_SSE_HEADER_TIMEOUT_MS),
            ),
        })
    }

    /// Returns the active SSE idle watchdog duration.
    pub fn sse_idle_timeout(&self) -> Duration {
        self.sse_idle_timeout
    }

    /// Returns the short-request HTTP client for stream metadata / JSON appends / long-polls.
    pub(crate) fn short_http_client(&self) -> &reqwest::Client {
        &self.short_http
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
        on_event: F,
    ) -> PortResult<()>
    where
        O: FnOnce(),
        F: FnMut(SseEvent) -> Fut,
        Fut: std::future::Future<Output = PortResult<()>>,
    {
        match self
            .open_crdt_sse_once_with_server_time(
                sse_url,
                token,
                cancel,
                move |_| on_open(),
                on_event,
            )
            .await?
        {
            SseOutcome::Closed | SseOutcome::StreamGone => Ok(()),
        }
    }

    pub async fn open_crdt_sse_once_with_server_time<O, F, Fut>(
        &self,
        sse_url: &str,
        token: &str,
        cancel: &CancellationToken,
        on_open: O,
        on_event: F,
    ) -> PortResult<SseOutcome>
    where
        O: FnOnce(Option<u64>),
        F: FnMut(SseEvent) -> Fut,
        Fut: std::future::Future<Output = PortResult<()>>,
    {
        self.open_crdt_sse_once_with_metadata(
            sse_url,
            token,
            cancel,
            move |meta| on_open(meta.server_time_ms),
            on_event,
        )
        .await
    }

    pub async fn open_crdt_sse_once_with_metadata<O, F, Fut>(
        &self,
        sse_url: &str,
        token: &str,
        cancel: &CancellationToken,
        on_open: O,
        mut on_event: F,
    ) -> PortResult<SseOutcome>
    where
        O: FnOnce(SseOpenMetadata),
        F: FnMut(SseEvent) -> Fut,
        Fut: std::future::Future<Output = PortResult<()>>,
    {
        let req = self
            .sse_http
            .get(sse_url)
            .bearer_auth(token)
            .header(reqwest::header::ACCEPT, "text/event-stream");
        let mut resp = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Ok(SseOutcome::Closed),
            res = req.send() => res.map_err(|e| classify_transport_error("sse connect failed", e))?,
            _ = tokio::time::sleep(self.sse_header_timeout) => {
                lody_telemetry::tracing::warn!(
                    elapsed_ms = self.sse_header_timeout.as_millis() as u64,
                    "sse response header timeout; aborting stalled connect"
                );
                return Err(
                    PortError::with_code(
                        ErrorCode::Timeout,
                        format!(
                            "sse connect/header timeout after {}ms",
                            self.sse_header_timeout.as_millis()
                        ),
                    )
                    .with_disposition(ErrorDisposition::Retryable {
                        retry_after_ms: None,
                    }),
                );
            }
        };
        if resp.status() == StatusCode::GONE {
            return Ok(SseOutcome::StreamGone);
        }
        if !resp.status().is_success() {
            let retry_after = parse_retry_after_ms(resp.headers());
            return Err(classify_http_status_error(
                "sse",
                resp.status(),
                "",
                retry_after,
            ));
        }
        let authenticated_server_time_ms = parse_http_server_time_ms(resp.headers());
        let stream_tail_offset = resp
            .headers()
            .get("stream-tail-offset")
            .and_then(|v| v.to_str().ok())
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        on_open(SseOpenMetadata {
            server_time_ms: authenticated_server_time_ms,
            stream_tail_offset,
        });

        let mut buf: Vec<u8> = Vec::new();
        let mut current_event: Option<String> = None;
        let mut current_data: Vec<String> = Vec::new();
        let idle_timeout = self.sse_idle_timeout;
        let idle_sleep = tokio::time::sleep(idle_timeout);
        tokio::pin!(idle_sleep);

        loop {
            let chunk = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Ok(SseOutcome::Closed),
                next = resp.chunk() => match next {
                    Ok(Some(c)) => c,
                    Ok(None) => return Ok(SseOutcome::Closed),
                    Err(e) => {
                        return Err(classify_transport_error("sse chunk read failed", e));
                    }
                },
                _ = &mut idle_sleep => {
                    lody_telemetry::tracing::warn!(
                        elapsed_ms = idle_timeout.as_millis() as u64,
                        "sse stream idle watchdog timeout; closing silent connection"
                    );
                    return Err(
                        PortError::with_code(
                            ErrorCode::Timeout,
                            format!(
                                "sse stream idle timeout after {}ms without data or heartbeat",
                                idle_timeout.as_millis()
                            ),
                        )
                        .with_disposition(ErrorDisposition::Retryable {
                            retry_after_ms: None,
                        }),
                    );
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
            if !chunk.is_empty() {
                idle_sleep.set(tokio::time::sleep(idle_timeout));
            }
        }
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;

    #[test]
    fn parses_imf_fixdate_and_millis_server_time_headers() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(
            reqwest::header::DATE,
            reqwest::header::HeaderValue::from_static("Wed, 21 Oct 2015 07:28:00 GMT"),
        );
        assert_eq!(parse_http_server_time_ms(&headers), Some(1_445_412_480_000));
        headers.insert(
            "Stream-Server-Time-Ms",
            reqwest::header::HeaderValue::from_static("1700000000123"),
        );
        assert_eq!(parse_http_server_time_ms(&headers), Some(1_700_000_000_123));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn sse_idle_watchdog_disconnects_silent_stream_with_retryable_timeout() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        use tokio::net::TcpListener;
        use tokio::sync::oneshot;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (peer_closed_tx, peer_closed_rx) = oneshot::channel::<()>();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await.unwrap();
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            // Simulate a half-open silent stream until the client disconnects.
            let mut sink = [0u8; 16];
            drop(sock.read(&mut sink).await);
            let _ = peer_closed_tx.send(()).ok();
        });

        let client = StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap();
        assert_eq!(
            client.sse_idle_timeout(),
            Duration::from_millis(MIN_SSE_IDLE_TIMEOUT_MS)
        );
        let url = format!("http://{addr}/ds/lody/silent?live=sse&offset=-1");
        let cancel = CancellationToken::new();
        let (opened_tx, opened_rx) = oneshot::channel::<()>();

        let mut sse_task = tokio::spawn({
            let client = client.clone();
            let cancel = cancel.clone();
            async move {
                let mut opened_tx = Some(opened_tx);
                client
                    .open_crdt_sse_once_with_server_time(
                        &url,
                        "tok_silent",
                        &cancel,
                        move |_| {
                            if let Some(tx) = opened_tx.take() {
                                let _ = tx.send(()).ok();
                            }
                        },
                        |_ev| async { Ok(()) },
                    )
                    .await
            }
        });

        opened_rx.await.unwrap();

        tokio::time::pause();
        tokio::time::advance(Duration::from_millis(MIN_SSE_IDLE_TIMEOUT_MS - 1)).await;
        tokio::task::yield_now().await;
        assert!(
            !sse_task.is_finished(),
            "watchdog must not fire before 45s idle threshold"
        );

        tokio::time::advance(Duration::from_millis(10)).await;
        tokio::time::resume();

        let err = (&mut sse_task)
            .await
            .unwrap()
            .expect_err("silent SSE stream must time out");
        assert_eq!(err.code, ErrorCode::Timeout);
        assert_eq!(err.kind, PortErrorKind::Timeout);
        assert!(matches!(
            err.disposition,
            ErrorDisposition::Retryable { .. }
        ));

        // Dropping the response closes the socket so the peer observes disconnect.
        tokio::time::timeout(Duration::from_secs(2), peer_closed_rx)
            .await
            .expect("peer should observe socket close")
            .unwrap();
        server.abort();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn sse_idle_watchdog_stays_connected_across_heartbeats_and_delivers_events() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        use tokio::net::TcpListener;
        use tokio::sync::{mpsc, oneshot};

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (send_tx, mut send_rx) = mpsc::unbounded_channel::<&'static [u8]>();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await.unwrap();
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            while let Some(chunk) = send_rx.recv().await {
                if sock.write_all(chunk).await.is_err() {
                    break;
                }
            }
            let mut sink = [0u8; 16];
            drop(sock.read(&mut sink).await);
        });

        let client = StreamsHttpClient::new(&BackendNetworkPolicy::default()).unwrap();
        let url = format!("http://{addr}/ds/lody/heartbeat?live=sse&offset=-1");
        let cancel = CancellationToken::new();
        let (opened_tx, opened_rx) = oneshot::channel::<()>();
        let (event_tx, mut event_rx) = mpsc::unbounded_channel::<Vec<u8>>();

        let sse_task = tokio::spawn({
            let client = client.clone();
            let cancel = cancel.clone();
            async move {
                let mut opened_tx = Some(opened_tx);
                client
                    .open_crdt_sse_once_with_server_time(
                        &url,
                        "tok_hb",
                        &cancel,
                        move |_| {
                            if let Some(tx) = opened_tx.take() {
                                let _ = tx.send(()).ok();
                            }
                        },
                        move |ev| {
                            let event_tx = event_tx.clone();
                            async move {
                                if ev.event_type == "data"
                                    && let Some(bytes) = ev.decode_base64()
                                {
                                    drop(event_tx.send(bytes));
                                }
                                Ok(())
                            }
                        },
                    )
                    .await
            }
        });

        opened_rx.await.unwrap();

        // Emit four 15s heartbeats (total 60s > 45s watchdog); connection must remain alive.
        for _ in 0..4 {
            tokio::time::pause();
            tokio::time::advance(Duration::from_millis(SSE_HEARTBEAT_INTERVAL_MS)).await;
            tokio::time::resume();
            send_tx.send(b": keepalive\n\n").unwrap();
            // Let loopback I/O deliver and parse the heartbeat comment.
            for _ in 0..8 {
                tokio::task::yield_now().await;
            }
            assert!(
                !sse_task.is_finished(),
                "normal 15s heartbeat must keep SSE connection open"
            );
        }

        // After 60s total virtual elapsed time, deliver a real data event and verify receipt.
        send_tx.send(b"event: data\ndata: aGVsbG8=\n\n").unwrap();
        let received = tokio::time::timeout(Duration::from_secs(2), event_rx.recv())
            .await
            .expect("data event after heartbeats")
            .unwrap();
        assert_eq!(received, b"hello");

        cancel.cancel();
        let outcome = sse_task.await.unwrap().unwrap();
        assert_eq!(outcome, SseOutcome::Closed);
        server.abort();
    }
}
