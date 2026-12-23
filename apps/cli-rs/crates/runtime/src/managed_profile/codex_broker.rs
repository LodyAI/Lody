//! Loopback HTTP credential broker for Codex `api-key` + custom `baseUrl` profiles,
//! matching `apps/cli/src/agent/codex-credential-broker.ts`.
//!
//! Keeps the real upstream API key out of the Codex child process environment by
//! issuing a per-launch random capability token (`LODY_CODEX_API_KEY`) and forwarding
//! only allowlisted `/responses`, `/responses/compact`, and `/models` requests with
//! redirects disabled.

use super::codex_store::normalize_codex_endpoint;
use base64::Engine as _;
use lody_ports::{PortError, PortErrorKind, PortResult};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::Duration;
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

pub struct CodexCredentialBroker {
    pub base_url: String,
    pub capability: Zeroizing<String>,
    shutdown: Arc<AtomicBool>,
    addr: SocketAddr,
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

        let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "Codex endpoint bridge could not start",
            )
        })?;
        let addr = listener.local_addr().map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "Codex endpoint bridge could not start",
            )
        })?;
        listener.set_nonblocking(true).map_err(|_| {
            PortError::new(
                PortErrorKind::Internal,
                "Codex endpoint bridge could not start",
            )
        })?;

        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_bg = Arc::clone(&shutdown);
        let expected_auth = Zeroizing::new(format!("Bearer {}", capability.as_str()));
        let api_key_owned = Zeroizing::new(api_key.to_string());

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Internal,
                    "Codex endpoint bridge could not start",
                )
            })?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|_| {
                PortError::new(
                    PortErrorKind::Internal,
                    "Codex endpoint bridge could not start",
                )
            })?;

        let thread = std::thread::Builder::new()
            .name("codex-cred-broker".to_string())
            .spawn(move || {
                while !shutdown_bg.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            drop(stream.set_nonblocking(false));
                            drop(stream.set_read_timeout(Some(Duration::from_secs(15))));
                            drop(stream.set_write_timeout(Some(Duration::from_secs(120))));
                            handle_connection(
                                stream,
                                &rt,
                                &client,
                                &upstream,
                                expected_auth.as_str(),
                                api_key_owned.as_str(),
                            );
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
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
            addr,
            thread: Some(thread),
        })
    }

    pub fn close(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        drop(TcpStream::connect_timeout(
            &self.addr,
            Duration::from_millis(50),
        ));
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

fn is_allowed_path(method: &str, path: &str) -> bool {
    if method == "POST" {
        return matches!(path, "/responses" | "/responses/compact");
    }
    if method == "GET" {
        if path == "/models" {
            return true;
        }
        if let Some(ver) = path.strip_prefix("/models?client_version=") {
            return !ver.is_empty()
                && ver.len() <= 64
                && ver
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        }
    }
    false
}

fn write_json_error(stream: &mut TcpStream, status: u16, code: &str, message: &str) {
    let body = serde_json::json!({ "error": { "code": code, "message": message } }).to_string();
    let header = format!(
        "HTTP/1.1 {status} Error\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    drop(stream.write_all(header.as_bytes()));
    drop(stream.write_all(body.as_bytes()));
}

fn write_empty(stream: &mut TcpStream, status: u16) {
    let header =
        format!("HTTP/1.1 {status} Status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    drop(stream.write_all(header.as_bytes()));
}

fn handle_connection(
    mut stream: TcpStream,
    rt: &tokio::runtime::Runtime,
    client: &reqwest::Client,
    upstream: &str,
    expected_auth: &str,
    api_key: &str,
) {
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = request_line
        .trim_end_matches(['\r', '\n'])
        .split_whitespace();
    let Some(method) = parts.next() else {
        write_empty(&mut stream, 400);
        return;
    };
    let Some(path) = parts.next() else {
        write_empty(&mut stream, 400);
        return;
    };

    let mut auth_header = String::new();
    let mut content_length: usize = 0;
    let mut chunked = false;
    let mut forwarded_headers: Vec<(String, String)> = Vec::new();
    let mut header_count = 0usize;

    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        header_count += 1;
        if header_count > MAX_HEADER_COUNT {
            write_empty(&mut stream, 431);
            return;
        }
        let Some((name, value)) = trimmed.split_once(':') else {
            continue;
        };
        let lower = name.trim().to_ascii_lowercase();
        let val = value.trim();
        if lower == "authorization" {
            auth_header = val.to_string();
        } else if lower == "content-length" {
            content_length = val.parse::<usize>().unwrap_or(0);
        } else if lower == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
            chunked = true;
        } else if ALLOWED_FORWARDED_REQUEST_HEADERS.contains(&lower.as_str())
            && val.len() <= MAX_HEADER_VALUE_LEN
        {
            forwarded_headers.push((lower, val.to_string()));
        }
    }

    if !constant_time_eq(auth_header.as_bytes(), expected_auth.as_bytes()) {
        write_empty(&mut stream, 401);
        return;
    }
    if !is_allowed_path(method, path) {
        write_empty(&mut stream, 404);
        return;
    }

    let body = if method == "POST" {
        if chunked {
            match read_chunked_body(&mut reader) {
                Ok(b) => Some(b),
                Err(()) => {
                    write_empty(&mut stream, 400);
                    return;
                }
            }
        } else if content_length > MAX_REQUEST_BODY_BYTES {
            write_empty(&mut stream, 413);
            return;
        } else {
            let mut buf = vec![0u8; content_length];
            if content_length > 0 && reader.read_exact(&mut buf).is_err() {
                write_empty(&mut stream, 400);
                return;
            }
            Some(buf)
        }
    } else {
        None
    };

    let url = format!("{upstream}{path}");
    let outcome = rt.block_on(async {
        let mut req = match method {
            "POST" => client.post(&url).header("content-type", "application/json"),
            _ => client.get(&url),
        };
        req = req.header("authorization", format!("Bearer {api_key}"));
        for (k, v) in forwarded_headers {
            req = req.header(&k, &v);
        }
        if let Some(bytes) = body {
            req = req.body(bytes);
        }
        let resp = req.send().await?;
        let status = resp.status().as_u16();
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/json")
            .to_string();
        let mut resp_headers = Vec::new();
        for &name in ALLOWED_FORWARDED_RESPONSE_HEADERS {
            if let Some(val) = resp.headers().get(name).and_then(|v| v.to_str().ok())
                && val.len() <= MAX_HEADER_VALUE_LEN
            {
                resp_headers.push((name, val.to_string()));
            }
        }
        let bytes = resp.bytes().await?;
        Ok::<_, reqwest::Error>((status, content_type, resp_headers, bytes))
    });

    match outcome {
        Ok((status, content_type, resp_headers, bytes)) => {
            if (300..400).contains(&status) {
                write_json_error(
                    &mut stream,
                    502,
                    "redirect_not_allowed",
                    "Codex endpoint redirected the request",
                );
                return;
            }
            if !(200..300).contains(&status) {
                let code_status = if (400..600).contains(&status) {
                    status
                } else {
                    502
                };
                write_json_error(
                    &mut stream,
                    code_status,
                    "upstream_rejected",
                    "Codex endpoint rejected the request",
                );
                return;
            }
            let mut head = format!(
                "HTTP/1.1 {status} OK\r\nContent-Type: {content_type}\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n",
                bytes.len()
            );
            for (k, v) in resp_headers {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str("\r\n");
            drop(stream.write_all(head.as_bytes()));
            drop(stream.write_all(&bytes));
        }
        Err(_) => {
            write_json_error(
                &mut stream,
                502,
                "upstream_request_failed",
                "Codex endpoint request failed",
            );
        }
    }
}

fn read_chunked_body(reader: &mut BufReader<TcpStream>) -> Result<Vec<u8>, ()> {
    let mut out = Vec::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).map_err(|_| ())? == 0 {
            return Err(());
        }
        let hex_part = line.trim().split(';').next().unwrap_or("");
        let size = usize::from_str_radix(hex_part, 16).map_err(|_| ())?;
        if size == 0 {
            let mut trailing = String::new();
            drop(reader.read_line(&mut trailing));
            break;
        }
        if out.len().saturating_add(size) > MAX_REQUEST_BODY_BYTES {
            return Err(());
        }
        let start = out.len();
        out.resize(start + size, 0);
        reader.read_exact(&mut out[start..]).map_err(|_| ())?;
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf).map_err(|_| ())?;
    }
    Ok(out)
}
