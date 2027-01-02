use super::flow::{
    DeviceH264Flow, H264Packet, SimulatorFrameFlow, jpeg_dimensions, simulator_scale,
};
use super::viewer::device_viewer_html;
use futures_util::{SinkExt, StreamExt};
use lody_ports::{ClockPort, PortError, PortErrorKind, PortResult};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::handshake::server::{
    ErrorResponse as WsErrorResponse, Request as WsRequest, Response as WsResponse,
};
use tokio_util::sync::CancellationToken;

const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob:";

/// Media event emitted by a platform stream channel into the shared gateway.
pub enum DeviceMediaEvent {
    Size { width: u32, height: u32 },
    H264(Vec<H264Packet>),
    Jpeg(Vec<u8>),
    CodecError,
    Closed,
}

/// Platform-specific media & touch stream (Baguette WS for iOS, scrcpy for Android).
#[async_trait::async_trait]
pub trait DeviceStreamChannel: Send {
    async fn next_event(&mut self) -> DeviceMediaEvent;
    async fn configure_h264(&mut self, bitrate: u32, fps: u32) -> PortResult<()>;
    async fn set_scale(&mut self, scale: u32) -> PortResult<()>;
    async fn request_keyframe(&mut self) -> PortResult<()>;
    async fn send_touch(&mut self, msg: &Value, force_up: bool) -> PortResult<()>;
    async fn close(&mut self);
}

/// Platform-specific device backend plugged into the shared [`DevicePreviewGateway`].
#[async_trait::async_trait]
pub trait DevicePreviewBackend: Send + Sync {
    fn supports_mjpeg(&self) -> bool;
    fn native_rotation(&self) -> bool;
    fn rotation(&self) -> u16;
    async fn initialize(&self) -> PortResult<()>;
    async fn execute_control(&self, raw_control: &Value) -> PortResult<()>;
    async fn read_exterior(&self) -> PortResult<Option<(Value, Vec<u8>)>>;
    async fn open_stream(&self, h264: bool) -> PortResult<Box<dyn DeviceStreamChannel>>;
    async fn close(&self);
}

#[derive(Debug, Clone)]
enum ClientMsg {
    Heartbeat,
    KeyframeRequest,
    StreamConfig { width: u32, height: u32, dpr: f64 },
    FrameAck { sequence: u32 },
    Touch(Value),
}

fn num_in(v: &Value, lo: f64, hi: f64, int_only: bool) -> Option<f64> {
    let n = v.as_f64()?;
    if !n.is_finite() || n < lo || n > hi {
        return None;
    }
    if int_only && n.fract() != 0.0 {
        return None;
    }
    Some(n)
}

fn parse_client_msg(raw: &str) -> Option<ClientMsg> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let obj = val.as_object()?;
    let t = obj.get("type")?.as_str()?;
    match t {
        "heartbeat" if obj.len() == 1 => Some(ClientMsg::Heartbeat),
        "keyframe-request" if obj.len() == 1 => Some(ClientMsg::KeyframeRequest),
        "stream-config" => {
            if obj.len() != 4 {
                return None;
            }
            let width = num_in(obj.get("width")?, 1.0, 8192.0, true)? as u32;
            let height = num_in(obj.get("height")?, 1.0, 8192.0, true)? as u32;
            let dpr = num_in(obj.get("dpr")?, 0.5, 2.0, false)?;
            Some(ClientMsg::StreamConfig { width, height, dpr })
        }
        "frame-ack" => {
            if obj.len() != 2 {
                return None;
            }
            let seq = num_in(obj.get("sequence")?, 1.0, u32::MAX as f64, true)? as u32;
            Some(ClientMsg::FrameAck { sequence: seq })
        }
        "touch1-down" | "touch1-move" | "touch1-up" => {
            if !obj
                .keys()
                .all(|k| matches!(k.as_str(), "type" | "x" | "y" | "width" | "height" | "edge"))
            {
                return None;
            }
            let w = num_in(obj.get("width")?, 1.0, 16384.0, true)?;
            let h = num_in(obj.get("height")?, 1.0, 16384.0, true)?;
            num_in(obj.get("x")?, 0.0, w, false)?;
            num_in(obj.get("y")?, 0.0, h, false)?;
            if let Some(edge) = obj.get("edge")
                && edge.as_str() != Some("bottom")
            {
                return None;
            }
            Some(ClientMsg::Touch(val))
        }
        "touch2-down" | "touch2-move" | "touch2-up" => {
            if !obj.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "type" | "x1" | "y1" | "x2" | "y2" | "width" | "height"
                )
            }) {
                return None;
            }
            let w = num_in(obj.get("width")?, 1.0, 16384.0, true)?;
            let h = num_in(obj.get("height")?, 1.0, 16384.0, true)?;
            num_in(obj.get("x1")?, 0.0, w, false)?;
            num_in(obj.get("y1")?, 0.0, h, false)?;
            num_in(obj.get("x2")?, 0.0, w, false)?;
            num_in(obj.get("y2")?, 0.0, h, false)?;
            Some(ClientMsg::Touch(val))
        }
        _ => None,
    }
}

type ExteriorAsset = (Value, Vec<u8>);

struct GatewayState {
    operation_id: String,
    path: String,
    remote_path: String,
    local_origin: String,
    backend: Arc<dyn DevicePreviewBackend>,
    control_busy: AtomicBool,
    exterior_cache: tokio::sync::Mutex<Option<Option<ExteriorAsset>>>,
    active_viewers: AtomicUsize,
    last_viewer_closed_ms: AtomicU64,
    active_fn: Arc<dyn Fn() -> bool + Send + Sync>,
    renew_fn: Arc<dyn Fn() + Send + Sync>,
    clock: Arc<dyn ClockPort>,
    cancel: CancellationToken,
}

impl GatewayState {
    fn ok_origin(&self, host: Option<&str>, req_origin: Option<&str>) -> bool {
        let local_host = self.local_origin.strip_prefix("http://").unwrap_or("");
        host == Some(local_host) && req_origin.is_none_or(|o| o == self.local_origin)
    }

    fn post_origin_ok(&self, req_origin: Option<&str>) -> bool {
        req_origin == Some(self.local_origin.as_str())
    }
}

pub struct DevicePreviewGateway {
    pub port: u16,
    pub path: String,
    pub remote_path: String,
    state: Arc<GatewayState>,
    server_done: CancellationToken,
}

impl DevicePreviewGateway {
    pub async fn start(
        operation_id: String,
        backend: Arc<dyn DevicePreviewBackend>,
        active_fn: Arc<dyn Fn() -> bool + Send + Sync>,
        renew_fn: Arc<dyn Fn() + Send + Sync>,
        clock: Arc<dyn ClockPort>,
    ) -> PortResult<Self> {
        backend.initialize().await?;
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, format!("gateway bind: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            .port();
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let path = format!("/simulator/{token}/");
        let remote_path = format!("{path}remote/");
        let local_origin = format!("http://127.0.0.1:{port}");
        let cancel = CancellationToken::new();
        let now_ms = clock.now_monotonic_ms().as_u64();
        let state = Arc::new(GatewayState {
            operation_id,
            path: path.clone(),
            remote_path: remote_path.clone(),
            local_origin,
            backend,
            control_busy: AtomicBool::new(false),
            exterior_cache: tokio::sync::Mutex::new(None),
            active_viewers: AtomicUsize::new(0),
            last_viewer_closed_ms: AtomicU64::new(now_ms),
            active_fn,
            renew_fn,
            clock,
            cancel: cancel.clone(),
        });
        let server_done = CancellationToken::new();
        let st_loop = Arc::clone(&state);
        let done_loop = server_done.clone();
        lody_task_scope::spawn_named("runtime.device_preview_gateway", async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    res = listener.accept() => {
                        let Ok((stream, _)) = res else { break; };
                        let st = Arc::clone(&st_loop);
                        lody_task_scope::spawn_named("runtime.device_preview_conn", async move {
                            handle_connection(stream, st).await;
                        });
                    }
                }
            }
            done_loop.cancel();
        });
        Ok(Self {
            port,
            path,
            remote_path,
            state,
            server_done,
        })
    }

    #[allow(dead_code)]
    pub fn no_viewer_elapsed_ms(&self, now_ms: u64) -> Option<u64> {
        if self.state.active_viewers.load(Ordering::Acquire) > 0 {
            return None;
        }
        let since = self.state.last_viewer_closed_ms.load(Ordering::Acquire);
        Some(now_ms.saturating_sub(since))
    }

    pub async fn close(&self) {
        self.state.cancel.cancel();
        self.state.backend.close().await;
        drop(tokio::time::timeout(Duration::from_secs(2), self.server_done.cancelled()).await);
    }
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: Option<&str>,
    body: &[u8],
) {
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n",
        body.len()
    );
    if let Some(ct) = content_type {
        head.push_str(&format!("Content-Type: {ct}\r\n"));
        if ct.starts_with("text/") {
            head.push_str("Referrer-Policy: no-referrer\r\n");
            head.push_str(&format!("Content-Security-Policy: {CSP}\r\n"));
        } else {
            head.push_str("X-Content-Type-Options: nosniff\r\n");
        }
    }
    head.push_str("\r\n");
    drop(stream.write_all(head.as_bytes()).await);
    if !body.is_empty() {
        drop(stream.write_all(body).await);
    }
    drop(stream.shutdown().await);
}

async fn handle_connection(mut stream: TcpStream, state: Arc<GatewayState>) {
    let mut peek_buf = vec![0u8; 8192];
    let n = match tokio::time::timeout(Duration::from_secs(10), stream.peek(&mut peek_buf)).await {
        Ok(Ok(n)) if n > 0 => n,
        _ => return,
    };
    let head_str = String::from_utf8_lossy(&peek_buf[..n]);
    let is_upgrade = head_str.lines().any(|l| {
        l.to_ascii_lowercase().starts_with("upgrade:")
            && l.to_ascii_lowercase().contains("websocket")
    });
    if is_upgrade {
        handle_ws_upgrade(stream, state).await;
        return;
    }

    let mut raw = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut tmp)).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => return,
            Ok(Ok(read_n)) => {
                raw.extend_from_slice(&tmp[..read_n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = pos + 4;
                    break;
                }
                if raw.len() > 16384 {
                    write_http_response(&mut stream, 431, "Too Large", None, &[]).await;
                    return;
                }
            }
        }
    }
    let header_text = String::from_utf8_lossy(&raw[..header_end]);
    let mut lines = header_text.lines();
    let Some(req_line) = lines.next() else {
        return;
    };
    let mut parts = req_line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
        return;
    };
    let mut host = None;
    let mut origin = None;
    let mut content_type = None;
    let mut content_len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            match k.trim().to_ascii_lowercase().as_str() {
                "host" => host = Some(v.trim().to_string()),
                "origin" => origin = Some(v.trim().to_string()),
                "content-type" => content_type = Some(v.trim().to_string()),
                "content-length" => content_len = v.trim().parse().unwrap_or(0),
                _ => {}
            }
        }
    }

    if !(state.active_fn)() || state.cancel.is_cancelled() {
        write_http_response(&mut stream, 410, "Gone", None, &[]).await;
        return;
    }
    if !state.ok_origin(host.as_deref(), origin.as_deref()) {
        write_http_response(&mut stream, 403, "Forbidden", None, &[]).await;
        return;
    }

    let req_path = target.split('?').next().unwrap_or("/");
    let (is_remote, rel) = if let Some(r) = req_path.strip_prefix(&state.remote_path) {
        (true, r)
    } else if let Some(r) = req_path.strip_prefix(&state.path) {
        (false, r)
    } else {
        write_http_response(&mut stream, 404, "Not Found", None, &[]).await;
        return;
    };

    match (method, rel) {
        ("GET", "") => {
            let html = device_viewer_html(
                &state.operation_id,
                state.backend.rotation(),
                is_remote,
                state.backend.supports_mjpeg(),
                state.backend.native_rotation(),
            );
            write_http_response(
                &mut stream,
                200,
                "OK",
                Some("text/html; charset=utf-8"),
                html.as_bytes(),
            )
            .await;
        }
        ("GET", "rtc-config") => {
            write_http_response(&mut stream, 503, "Service Unavailable", None, &[]).await;
        }
        ("GET", "exterior.json") | ("GET", "bezel.png") => {
            let mut cache = state.exterior_cache.lock().await;
            if cache.is_none() {
                let res = state.backend.read_exterior().await;
                *cache = Some(res.ok().flatten());
            }
            let asset = cache.as_ref().and_then(|o| o.clone());
            drop(cache);
            let Some((geom, png)) = asset else {
                write_http_response(&mut stream, 404, "Not Found", None, &[]).await;
                return;
            };
            if !(state.active_fn)() || state.cancel.is_cancelled() {
                write_http_response(&mut stream, 410, "Gone", None, &[]).await;
                return;
            }
            if rel == "bezel.png" {
                write_http_response(&mut stream, 200, "OK", Some("image/png"), &png).await;
            } else {
                let body = serde_json::to_vec(&geom).unwrap_or_default();
                write_http_response(&mut stream, 200, "OK", Some("application/json"), &body).await;
            }
        }
        ("POST", "control") => {
            if !state.post_origin_ok(origin.as_deref()) {
                write_http_response(&mut stream, 403, "Forbidden", None, &[]).await;
                return;
            }
            if content_type.as_deref() != Some("application/json") || content_len > 128 * 1024 {
                let body = serde_json::to_vec(&json!({ "success": false, "error": "failed" }))
                    .unwrap_or_default();
                write_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    Some("application/json"),
                    &body,
                )
                .await;
                return;
            }
            let mut body = raw[header_end..].to_vec();
            while body.len() < content_len {
                let Ok(Ok(n)) =
                    tokio::time::timeout(Duration::from_secs(10), stream.read(&mut tmp)).await
                else {
                    return;
                };
                if n == 0 {
                    break;
                }
                body.extend_from_slice(&tmp[..n]);
                if body.len() > 128 * 1024 {
                    write_http_response(&mut stream, 413, "Payload Too Large", None, &[]).await;
                    return;
                }
            }
            body.truncate(content_len);
            let Ok(parsed) = serde_json::from_slice::<Value>(&body) else {
                let out = serde_json::to_vec(&json!({ "success": false, "error": "failed" }))
                    .unwrap_or_default();
                write_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    Some("application/json"),
                    &out,
                )
                .await;
                return;
            };
            let op_match = parsed.get("operationId").and_then(Value::as_str)
                == Some(state.operation_id.as_str());
            let req_id_ok = parsed
                .get("requestId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty() && s.len() <= 200);
            let Some(ctrl_val) = parsed.get("control").filter(|_| op_match && req_id_ok) else {
                let out = serde_json::to_vec(&json!({ "success": false, "error": "failed" }))
                    .unwrap_or_default();
                write_http_response(
                    &mut stream,
                    400,
                    "Bad Request",
                    Some("application/json"),
                    &out,
                )
                .await;
                return;
            };
            if state.control_busy.swap(true, Ordering::AcqRel) {
                let out = serde_json::to_vec(&json!({ "success": false, "error": "busy" }))
                    .unwrap_or_default();
                write_http_response(&mut stream, 200, "OK", Some("application/json"), &out).await;
                return;
            }
            let exec_res = state.backend.execute_control(ctrl_val).await;
            state.control_busy.store(false, Ordering::Release);
            let (status, resp_val) = match exec_res {
                Ok(()) if (state.active_fn)() && !state.cancel.is_cancelled() => {
                    (state.renew_fn)();
                    (
                        200u16,
                        json!({ "success": true, "rotation": state.backend.rotation() }),
                    )
                }
                Ok(()) => (200, json!({ "success": false, "error": "unavailable" })),
                Err(e) if e.kind == PortErrorKind::InvalidInput => {
                    (400, json!({ "success": false, "error": "failed" }))
                }
                Err(_) => (
                    200,
                    json!({
                        "success": false,
                        "error": if (state.active_fn)() && !state.cancel.is_cancelled() { "failed" } else { "unavailable" }
                    }),
                ),
            };
            let out = serde_json::to_vec(&resp_val).unwrap_or_default();
            let reason = if status == 200 { "OK" } else { "Bad Request" };
            write_http_response(&mut stream, status, reason, Some("application/json"), &out).await;
        }
        _ => {
            write_http_response(&mut stream, 404, "Not Found", None, &[]).await;
        }
    }
}

#[allow(clippy::result_large_err)]
async fn handle_ws_upgrade(stream: TcpStream, state: Arc<GatewayState>) {
    let mut uri_opt: Option<String> = None;
    let st_check = Arc::clone(&state);
    let ws = match tokio_tungstenite::accept_hdr_async(
        stream,
        |req: &WsRequest, resp: WsResponse| -> Result<WsResponse, WsErrorResponse> {
            let host = req.headers().get("host").and_then(|v| v.to_str().ok());
            let origin = req.headers().get("origin").and_then(|v| v.to_str().ok());
            let uri = req.uri().to_string();
            let req_path = uri.split('?').next().unwrap_or("/");
            let is_stream = req_path == format!("{}stream", st_check.path)
                || req_path == format!("{}stream", st_check.remote_path);
            if !(st_check.active_fn)()
                || st_check.cancel.is_cancelled()
                || !st_check.ok_origin(host, origin)
                || !is_stream
            {
                let mut err = WsErrorResponse::new(None);
                *err.status_mut() = http::StatusCode::FORBIDDEN;
                return Err(err);
            }
            uri_opt = Some(uri);
            Ok(resp)
        },
    )
    .await
    {
        Ok(ws) => ws,
        Err(_) => return,
    };

    let uri = uri_opt.unwrap_or_default();
    let (remote, h264, mut vp) = if let Ok(u) = url::Url::parse(&format!("http://localhost{uri}")) {
        let remote = u.path() == format!("{}stream", state.remote_path);
        let h264 = u.query_pairs().any(|(k, v)| k == "codec" && v == "h264");
        let mut w = None;
        let mut h = None;
        let mut dpr = None;
        for (k, v) in u.query_pairs() {
            match k.as_ref() {
                "w" => w = v.parse::<u32>().ok().filter(|&n| (1..=8192).contains(&n)),
                "h" => h = v.parse::<u32>().ok().filter(|&n| (1..=8192).contains(&n)),
                "dpr" => {
                    dpr = v
                        .parse::<f64>()
                        .ok()
                        .filter(|&n| n.is_finite() && (0.5..=2.0).contains(&n));
                }
                _ => {}
            }
        }
        (remote, h264, w.zip(h).zip(dpr).map(|((w, h), d)| (w, h, d)))
    } else {
        (false, false, None)
    };

    let (mut client_tx, mut client_rx) = ws.split();
    if !h264 && !state.backend.supports_mjpeg() {
        drop(
            client_tx
                .send(WsMessage::Close(Some(
                    tokio_tungstenite::tungstenite::protocol::CloseFrame {
                        code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Library(4002),
                        reason: "codec".into(),
                    },
                )))
                .await,
        );
        return;
    }

    let Ok(mut channel) = state.backend.open_stream(h264).await else {
        return;
    };
    state.active_viewers.fetch_add(1, Ordering::AcqRel);

    let mut v_flow = h264.then(|| DeviceH264Flow::new(remote));
    let mut j_flow = (!h264).then(|| SimulatorFrameFlow::new(remote));
    let mut native: Option<(u32, u32)> = None;
    let mut scale: u32 = 1;
    let mut last_scale_ms: Option<u64> = None;
    let mut active_touch: Option<Value> = None;

    if let Some(vf) = v_flow.as_ref() {
        drop(channel.configure_h264(vf.target_bitrate, 30).await);
    }

    let tick_ms = j_flow
        .as_ref()
        .map_or(16, |jf| (1000 / jf.target_fps).max(16));
    let mut ticker = tokio::time::interval(Duration::from_millis(tick_ms));

    loop {
        tokio::select! {
            _ = state.cancel.cancelled() => break,
            _ = ticker.tick() => {
                let now_ms = state.clock.now_monotonic_ms().as_u64();
                let oldest = v_flow.as_ref().map_or_else(
                    || j_flow.as_ref().map_or(0, |f| f.oldest_age_ms(now_ms)),
                    |f| f.oldest_age_ms(now_ms),
                );
                if !(state.active_fn)() || oldest > 10_000 {
                    break;
                }
                if let (Some(n), Some(v)) = (native, vp)
                    && last_scale_ms.is_none_or(|t| now_ms.saturating_sub(t) >= 1000)
                {
                    let vs = simulator_scale(n, v, remote);
                    let next = if v_flow.is_some() { vs.min(2) } else { vs };
                    if next != scale {
                        scale = next;
                        last_scale_ms = Some(now_ms);
                        drop(channel.set_scale(scale).await);
                    }
                }
                if vp.is_some() {
                    if let Some(vf) = v_flow.as_mut() {
                        let (pkt, need_idr) = vf.take(now_ms);
                        if need_idr {
                            drop(channel.request_keyframe().await);
                        }
                        if let Some(bin) = pkt
                            && client_tx.send(WsMessage::Binary(bin.into())).await.is_err()
                        {
                            break;
                        }
                    } else if let Some(jf) = j_flow.as_mut()
                        && let Some(bin) = jf.take(now_ms)
                        && client_tx.send(WsMessage::Binary(bin.into())).await.is_err()
                    {
                        break;
                    }
                }
            }
            c_msg = client_rx.next() => {
                let Some(Ok(msg)) = c_msg else { break; };
                if msg.is_close() { break; }
                if msg.is_ping() || msg.is_pong() { continue; }
                let WsMessage::Text(text) = msg else { break; };
                let Some(parsed) = parse_client_msg(&text) else { break; };
                match parsed {
                    ClientMsg::Heartbeat => (state.renew_fn)(),
                    ClientMsg::StreamConfig { width, height, dpr } => {
                        vp = Some((width, height, dpr));
                    }
                    ClientMsg::FrameAck { sequence } => {
                        let ok = v_flow.as_mut().map_or_else(
                            || j_flow.as_mut().is_some_and(|f| f.acknowledge(sequence)),
                            |f| f.acknowledge(sequence),
                        );
                        if !ok { break; }
                    }
                    ClientMsg::KeyframeRequest => {
                        if let Some(vf) = v_flow.as_mut()
                            && vf.recover(state.clock.now_monotonic_ms().as_u64())
                        {
                            drop(channel.request_keyframe().await);
                        }
                    }
                    ClientMsg::Touch(tm) => {
                        let t = tm.get("type").and_then(Value::as_str).unwrap_or("");
                        let is_down = t.ends_with("-down");
                        let is_up = t.ends_with("-up");
                        if (is_down && active_touch.is_some()) || (!is_down && active_touch.is_none()) {
                            continue;
                        }
                        if let Some(prev) = active_touch.as_ref() {
                            let prev_t = prev.get("type").and_then(Value::as_str).unwrap_or("");
                            if prev_t.get(..6) != t.get(..6) {
                                break;
                            }
                            if tm.get("x").is_some() && prev.get("edge") != tm.get("edge") {
                                break;
                            }
                        }
                        if is_down && tm.get("edge").is_some() {
                            let y = tm.get("y").and_then(Value::as_f64).unwrap_or(0.0);
                            let h = tm.get("height").and_then(Value::as_f64).unwrap_or(1.0);
                            if y < h * 0.93 {
                                break;
                            }
                        }
                        active_touch = if is_up { None } else { Some(tm.clone()) };
                        (state.renew_fn)();
                        if channel.send_touch(&tm, false).await.is_err() {
                            break;
                        }
                    }
                }
            }
            evt = channel.next_event() => {
                let now_ms = state.clock.now_monotonic_ms().as_u64();
                match evt {
                    DeviceMediaEvent::Size { width, height } => {
                        native = Some((width, height));
                    }
                    DeviceMediaEvent::H264(pkts) => {
                        if let Some(vf) = v_flow.as_mut() {
                            let mut codec_err = false;
                            for p in pkts {
                                match vf.offer(p, now_ms) {
                                    Ok(true) => drop(channel.request_keyframe().await),
                                    Ok(false) => {}
                                    Err(_) => {
                                        codec_err = true;
                                        break;
                                    }
                                }
                            }
                            if codec_err {
                                drop(client_tx.send(WsMessage::Close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                    code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Library(4002),
                                    reason: "codec".into(),
                                }))).await);
                                break;
                            }
                        }
                    }
                    DeviceMediaEvent::Jpeg(bin) => {
                        if let Some(jf) = j_flow.as_mut() {
                            if native.is_none() {
                                native = jpeg_dimensions(&bin);
                            }
                            jf.offer(bin);
                        }
                    }
                    DeviceMediaEvent::CodecError => {
                        drop(client_tx.send(WsMessage::Close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
                            code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Library(4002),
                            reason: "codec".into(),
                        }))).await);
                        break;
                    }
                    DeviceMediaEvent::Closed => break,
                }
            }
        }
    }

    if let Some(held) = active_touch {
        drop(channel.send_touch(&held, true).await);
    }
    channel.close().await;
    drop(client_tx.close().await);
    let prev = state.active_viewers.fetch_sub(1, Ordering::AcqRel);
    if prev == 1 {
        state
            .last_viewer_closed_ms
            .store(state.clock.now_monotonic_ms().as_u64(), Ordering::Release);
    }
}
