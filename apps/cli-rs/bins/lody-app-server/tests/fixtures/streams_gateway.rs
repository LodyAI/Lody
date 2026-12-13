use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

#[derive(Clone, Debug)]
pub struct StreamGatewayEvent {
    pub method: String,
    pub path: String,
    pub status: u16,
    pub req_body_bytes: usize,
    pub cred_role: &'static str,
}

#[derive(Default)]
pub struct StreamGatewayState {
    pub token_roles: HashMap<String, &'static str>,
    pub events: Vec<StreamGatewayEvent>,
}

pub struct StreamSnapshot {
    pub status: u16,
    pub next_offset: String,
    pub body: Vec<u8>,
}

pub struct ProxyGuard(Option<JoinHandle<()>>);

impl Drop for ProxyGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

pub fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

pub fn summarize_stream_appends(events: &[StreamGatewayEvent], path: &str) -> (usize, usize) {
    events
        .iter()
        .filter(|e| {
            e.cred_role == "rust"
                && e.method == "POST"
                && e.path == path
                && (200..300).contains(&e.status)
                && e.req_body_bytes > 0
        })
        .fold((0usize, 0usize), |(cnt, bytes), e| {
            (cnt + 1, bytes + e.req_body_bytes)
        })
}

fn encode_uri_component(input: &str) -> String {
    let hex_char = |n: u8| -> char {
        if n < 10 {
            (b'0' + n) as char
        } else {
            (b'A' + (n - 10)) as char
        }
    };
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(hex_char((b >> 4) & 0x0f));
            out.push(hex_char(b & 0x0f));
        }
    }
    out
}

fn percent_decode_str(input: &str) -> String {
    let hex_val = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'%'
            && idx + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[idx + 1]), hex_val(bytes[idx + 2]))
        {
            out.push((hi << 4) | lo);
            idx += 3;
            continue;
        }
        out.push(bytes[idx]);
        idx += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn read_until_double_crlf(
    stream: &mut TcpStream,
    max_bytes: usize,
) -> Result<(Vec<u8>, usize), String> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return Ok((buf, pos + 4));
        }
        if buf.len() >= max_bytes {
            return Err("HTTP header exceeded limit".to_string());
        }
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|e| format!("read HTTP headers: {e}"))?;
        if n == 0 {
            return Err("unexpected EOF before HTTP header terminator".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn rewrite_http1_headers(raw_hdr: &str, new_host: Option<&str>) -> Vec<u8> {
    let mut out = String::with_capacity(raw_hdr.len() + 32);
    let mut lines = raw_hdr.split("\r\n");
    if let Some(first) = lines.next() {
        out.push_str(first);
        out.push_str("\r\n");
    }
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let name = line
            .split_once(':')
            .map(|(k, _)| k.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if matches!(
            name.as_str(),
            "connection" | "keep-alive" | "proxy-connection"
        ) {
            continue;
        }
        if name == "host"
            && let Some(host) = new_host
        {
            out.push_str("Host: ");
            out.push_str(host);
            out.push_str("\r\n");
            continue;
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out.push_str("Connection: close\r\n\r\n");
    out.into_bytes()
}

async fn forward_chunked_body(
    client: &mut TcpStream,
    initial: &[u8],
    upstream: &mut TcpStream,
) -> Result<usize, String> {
    let mut buf = initial.to_vec();
    let mut total_payload = 0usize;
    let mut tmp = [0u8; 4096];
    loop {
        let line_end = loop {
            if let Some(pos) = buf.windows(2).position(|w| w == b"\r\n") {
                break pos;
            }
            let n = client
                .read(&mut tmp)
                .await
                .map_err(|e| format!("read chunk size: {e}"))?;
            if n == 0 {
                return Err("EOF during chunked request size".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
        };
        let line =
            std::str::from_utf8(&buf[..line_end]).map_err(|_| "non-utf8 chunk size".to_string())?;
        let size_hex = line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("invalid chunk size '{size_hex}'"))?;
        if chunk_size == 0 {
            let tail_start = line_end + 2;
            let end_pos = loop {
                if buf.len() >= tail_start + 2 && &buf[tail_start..tail_start + 2] == b"\r\n" {
                    break tail_start + 2;
                }
                if let Some(pos) = buf[tail_start..].windows(4).position(|w| w == b"\r\n\r\n") {
                    break tail_start + pos + 4;
                }
                let n = client
                    .read(&mut tmp)
                    .await
                    .map_err(|e| format!("read chunk trailers: {e}"))?;
                if n == 0 {
                    return Err("EOF during chunk trailers".to_string());
                }
                buf.extend_from_slice(&tmp[..n]);
            };
            upstream
                .write_all(&buf[..end_pos])
                .await
                .map_err(|e| format!("forward final chunk: {e}"))?;
            return Ok(total_payload);
        }
        let needed = line_end + 2 + chunk_size + 2;
        while buf.len() < needed {
            let n = client
                .read(&mut tmp)
                .await
                .map_err(|e| format!("read chunk data: {e}"))?;
            if n == 0 {
                return Err("EOF during chunked payload".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        upstream
            .write_all(&buf[..needed])
            .await
            .map_err(|e| format!("forward chunk data: {e}"))?;
        total_payload += chunk_size;
        drop(buf.drain(..needed));
    }
}

async fn proxy_single_streams_exchange(
    mut client: TcpStream,
    upstream_authority: String,
    state: Arc<Mutex<StreamGatewayState>>,
) -> Result<(), String> {
    let (req_raw, req_hdr_end) = read_until_double_crlf(&mut client, 65_536).await?;
    let req_hdr_str =
        std::str::from_utf8(&req_raw[..req_hdr_end]).map_err(|_| "invalid HTTP headers")?;
    let mut lines = req_hdr_str.lines();
    let req_line = lines.next().unwrap_or("");
    let mut req_parts = req_line.split_whitespace();
    let method = req_parts.next().unwrap_or("").to_string();
    let target = req_parts.next().unwrap_or("").to_string();

    let mut content_len = 0usize;
    let mut is_chunked = false;
    let mut auth_tok: Option<String> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                content_len = val.parse::<usize>().unwrap_or(0);
            } else if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            } else if key == "authorization"
                && let Some(tok) = val.strip_prefix("Bearer ")
            {
                auth_tok = Some(tok.trim().to_string());
            }
        }
    }

    let cred_role = {
        let g = state.lock();
        auth_tok
            .as_deref()
            .and_then(|tok| g.token_roles.get(tok).copied())
            .unwrap_or("unknown")
    };

    let mut upstream = TcpStream::connect(&upstream_authority)
        .await
        .map_err(|e| format!("connect upstream streams server: {e}"))?;
    let rewritten_req = rewrite_http1_headers(req_hdr_str, Some(&upstream_authority));
    upstream
        .write_all(&rewritten_req)
        .await
        .map_err(|e| format!("write upstream request headers: {e}"))?;

    let req_tail = &req_raw[req_hdr_end..];
    let req_body_bytes = if is_chunked {
        forward_chunked_body(&mut client, req_tail, &mut upstream).await?
    } else if content_len > 0 {
        let take = req_tail.len().min(content_len);
        if take > 0 {
            upstream
                .write_all(&req_tail[..take])
                .await
                .map_err(|e| format!("write upstream request tail: {e}"))?;
        }
        let mut forwarded = take;
        let mut buf = [0u8; 8192];
        while forwarded < content_len {
            let to_read = (content_len - forwarded).min(buf.len());
            let n = client
                .read(&mut buf[..to_read])
                .await
                .map_err(|e| format!("read request body: {e}"))?;
            if n == 0 {
                return Err("EOF while forwarding request body".to_string());
            }
            upstream
                .write_all(&buf[..n])
                .await
                .map_err(|e| format!("write upstream request body: {e}"))?;
            forwarded += n;
        }
        content_len
    } else {
        0
    };
    upstream
        .flush()
        .await
        .map_err(|e| format!("flush upstream request: {e}"))?;

    let (resp_raw, resp_hdr_end) = read_until_double_crlf(&mut upstream, 65_536).await?;
    let resp_hdr_str = std::str::from_utf8(&resp_raw[..resp_hdr_end])
        .map_err(|_| "invalid upstream response headers")?;
    let status = resp_hdr_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);
    let raw_path = target.split('?').next().unwrap_or("");
    let path = percent_decode_str(raw_path);
    // Record before forwarding response bytes so clients observe the event once `.await` resolves.
    state.lock().events.push(StreamGatewayEvent {
        method,
        path,
        status,
        req_body_bytes,
        cred_role,
    });

    let rewritten_resp = rewrite_http1_headers(resp_hdr_str, None);
    client
        .write_all(&rewritten_resp)
        .await
        .map_err(|e| format!("write client response headers: {e}"))?;
    if resp_raw.len() > resp_hdr_end {
        client
            .write_all(&resp_raw[resp_hdr_end..])
            .await
            .map_err(|e| format!("write client response tail: {e}"))?;
    }
    tokio::io::copy(&mut upstream, &mut client)
        .await
        .map_err(|e| format!("copy upstream response body: {e}"))?;
    drop(client.shutdown().await);
    Ok(())
}

pub async fn start_streams_gateway_proxy(
    streams_base_url: &str,
    state: Arc<Mutex<StreamGatewayState>>,
) -> Result<(String, ProxyGuard), String> {
    let authority = streams_base_url
        .trim()
        .trim_end_matches('/')
        .strip_prefix("http://")
        .ok_or_else(|| format!("unexpected streams_base_url: {streams_base_url}"))?
        .to_string();
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("bind streams gateway proxy: {e}"))?;
    let proxy_addr = listener
        .local_addr()
        .map_err(|e| format!("streams gateway local_addr: {e}"))?;
    let proxy_origin = format!("http://{proxy_addr}");
    let guard = ProxyGuard(Some(tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let upstream_authority = authority.clone();
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                drop(
                    Box::pin(proxy_single_streams_exchange(
                        stream,
                        upstream_authority,
                        st,
                    ))
                    .await,
                );
            });
        }
    })));
    Ok((proxy_origin, guard))
}

fn decode_chunked_bytes(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    loop {
        let Some(rel_end) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Err("malformed chunked response header".to_string());
        };
        let line = std::str::from_utf8(&raw[pos..pos + rel_end])
            .map_err(|_| "non-utf8 chunk length".to_string())?;
        let size_hex = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| format!("invalid chunk length '{size_hex}'"))?;
        pos += rel_end + 2;
        if size == 0 {
            break;
        }
        if pos + size + 2 > raw.len() {
            return Err("truncated chunked response payload".to_string());
        }
        out.extend_from_slice(&raw[pos..pos + size]);
        pos += size + 2;
    }
    Ok(out)
}

pub async fn read_stream_snapshot(
    streams_base_url: &str,
    bucket_id: &str,
    stream_id: &str,
    start_offset: &str,
) -> Result<StreamSnapshot, String> {
    let authority = streams_base_url
        .trim()
        .trim_end_matches('/')
        .strip_prefix("http://")
        .ok_or_else(|| format!("unexpected streams_base_url: {streams_base_url}"))?;
    let enc_bucket = encode_uri_component(bucket_id);
    let enc_stream = encode_uri_component(stream_id);
    let mut offset = start_offset.to_string();
    let mut total_body = Vec::new();
    for _ in 0..32 {
        let enc_offset = encode_uri_component(&offset);
        let req = format!(
            "GET /ds/{enc_bucket}/{enc_stream}?offset={enc_offset} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n"
        );
        let mut tcp = TcpStream::connect(authority)
            .await
            .map_err(|e| format!("connect streams server for snapshot: {e}"))?;
        tcp.write_all(req.as_bytes())
            .await
            .map_err(|e| format!("write stream GET: {e}"))?;
        let mut raw = Vec::new();
        tcp.read_to_end(&mut raw)
            .await
            .map_err(|e| format!("read stream GET response: {e}"))?;
        let Some(hdr_end) = raw.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4) else {
            return Err("stream GET response missing header terminator".to_string());
        };
        let hdr_str = std::str::from_utf8(&raw[..hdr_end])
            .map_err(|_| "stream GET response non-utf8 headers")?;
        let status = hdr_str
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(500);
        if status == 404 {
            return Ok(StreamSnapshot {
                status: 404,
                next_offset: String::new(),
                body: Vec::new(),
            });
        }
        if status != 200 && status != 204 {
            return Err(format!("unexpected stream GET HTTP status {status}"));
        }
        let mut next_offset: Option<String> = None;
        let mut up_to_date = status == 204;
        let mut chunked = false;
        for line in hdr_str.lines().skip(1) {
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim();
                if key == "stream-next-offset" {
                    next_offset = Some(val.to_string());
                } else if key == "stream-up-to-date" && val.eq_ignore_ascii_case("true") {
                    up_to_date = true;
                } else if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked")
                {
                    chunked = true;
                }
            }
        }
        if status == 200 {
            let raw_body = &raw[hdr_end..];
            if chunked {
                total_body.extend_from_slice(&decode_chunked_bytes(raw_body)?);
            } else {
                total_body.extend_from_slice(raw_body);
            }
        }
        if let Some(next) = next_offset {
            offset = next;
        }
        if up_to_date {
            return Ok(StreamSnapshot {
                status: 200,
                next_offset: offset,
                body: total_body,
            });
        }
    }
    Err("stream GET exceeded page budget without Stream-Up-To-Date".to_string())
}
