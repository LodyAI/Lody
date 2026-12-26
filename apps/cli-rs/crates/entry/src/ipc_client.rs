use super::{DaemonRunMetadata, IPC_TOKEN_HEADER, LOCAL_CONTROL_HEADER};
use lody_telemetry::ResultObserveExt as _;
use serde_json::Value;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::Path;
use std::time::Duration;

fn build_local_http_request(
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
) -> io::Result<(Vec<u8>, Vec<u8>)> {
    let payload = match body {
        Some(v) => serde_json::to_vec(v)?,
        None => Vec::new(),
    };

    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n{LOCAL_CONTROL_HEADER}: 1\r\n"
    );
    if let Some(tok) = token {
        req.push_str(&format!("{IPC_TOKEN_HEADER}: {tok}\r\n"));
    }
    for (hk, hv) in extra_headers {
        req.push_str(&format!("{hk}: {hv}\r\n"));
    }
    if body.is_some() {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        ));
    }
    req.push_str("\r\n");

    Ok((req.into_bytes(), payload))
}

fn parse_http_status_line(status_line: &str) -> u16 {
    status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500)
}

fn apply_http_header_line(trimmed: &str, chunked: &mut bool, content_len: &mut Option<usize>) {
    if let Some((k, v)) = trimmed.split_once(':') {
        if k.trim().eq_ignore_ascii_case("transfer-encoding")
            && v.to_ascii_lowercase().contains("chunked")
        {
            *chunked = true;
        } else if k.trim().eq_ignore_ascii_case("content-length") {
            *content_len = v.trim().parse::<usize>().ok();
        }
    }
}

pub fn send_unix_http(
    socket_path: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&Value>,
) -> io::Result<(u16, String)> {
    send_unix_http_with_headers(socket_path, method, path, token, &[], body)
}

#[cfg(unix)]
pub fn send_unix_http_with_headers(
    socket_path: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
) -> io::Result<(u16, String)> {
    send_unix_http_with_timeout(
        socket_path,
        method,
        path,
        token,
        extra_headers,
        body,
        Duration::from_secs(10),
    )
}

#[cfg(unix)]
pub fn send_unix_http_with_timeout(
    socket_path: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
    timeout: Duration,
) -> io::Result<(u16, String)> {
    use std::os::unix::net::UnixStream;

    let mut stream = UnixStream::connect(socket_path)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;

    let (req_bytes, payload) = build_local_http_request(method, path, token, extra_headers, body)?;
    stream.write_all(&req_bytes)?;
    if !payload.is_empty() {
        stream.write_all(&payload)?;
    }
    stream.flush()?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line)?;
    let status = parse_http_status_line(&status_line);

    let mut chunked = false;
    let mut content_len: Option<usize> = None;
    loop {
        let mut h = String::new();
        reader.read_line(&mut h)?;
        let trimmed = h.trim();
        if trimmed.is_empty() {
            break;
        }
        apply_http_header_line(trimmed, &mut chunked, &mut content_len);
    }

    let bytes = if chunked {
        let mut acc = Vec::new();
        loop {
            let mut sz_line = String::new();
            reader.read_line(&mut sz_line)?;
            let hex = sz_line.trim().split(';').next().unwrap_or("0");
            let n = usize::from_str_radix(hex, 16).unwrap_or(0);
            if n == 0 {
                break;
            }
            let mut buf = vec![0u8; n];
            reader.read_exact(&mut buf)?;
            acc.extend_from_slice(&buf);
            let mut crlf = [0u8; 2];
            reader
                .read_exact(&mut crlf)
                .log_trace_if_err("ipc.chunked_crlf");
        }
        acc
    } else if let Some(n) = content_len {
        let mut buf = vec![0u8; n];
        reader.read_exact(&mut buf)?;
        buf
    } else {
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf)?;
        buf
    };

    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}

#[cfg(windows)]
async fn send_named_pipe_http_async(
    pipe_name: String,
    req_bytes: Vec<u8>,
    payload: Vec<u8>,
) -> io::Result<(u16, String)> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    let stream = crate::named_pipe::connect_named_pipe_client(&pipe_name).await?;
    let (read_half, mut write_half) = tokio::io::split(stream);
    write_half.write_all(&req_bytes).await?;
    if !payload.is_empty() {
        write_half.write_all(&payload).await?;
    }
    write_half.flush().await?;

    let mut reader = BufReader::new(read_half);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).await?;
    let status = parse_http_status_line(&status_line);

    let mut chunked = false;
    let mut content_len: Option<usize> = None;
    loop {
        let mut h = String::new();
        reader.read_line(&mut h).await?;
        let trimmed = h.trim();
        if trimmed.is_empty() {
            break;
        }
        apply_http_header_line(trimmed, &mut chunked, &mut content_len);
    }

    let bytes = if chunked {
        let mut acc = Vec::new();
        loop {
            let mut sz_line = String::new();
            reader.read_line(&mut sz_line).await?;
            let hex = sz_line.trim().split(';').next().unwrap_or("0");
            let n = usize::from_str_radix(hex, 16).unwrap_or(0);
            if n == 0 {
                break;
            }
            let mut buf = vec![0u8; n];
            reader.read_exact(&mut buf).await?;
            acc.extend_from_slice(&buf);
            let mut crlf = [0u8; 2];
            reader
                .read_exact(&mut crlf)
                .await
                .log_trace_if_err("ipc.chunked_crlf");
        }
        acc
    } else if let Some(n) = content_len {
        let mut buf = vec![0u8; n];
        reader.read_exact(&mut buf).await?;
        buf
    } else {
        let mut buf = Vec::new();
        reader.read_to_end(&mut buf).await?;
        buf
    };

    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}

#[cfg(windows)]
pub fn send_unix_http_with_headers(
    socket_path: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
) -> io::Result<(u16, String)> {
    send_unix_http_with_timeout(
        socket_path,
        method,
        path,
        token,
        extra_headers,
        body,
        Duration::from_secs(10),
    )
}

#[cfg(windows)]
pub fn send_unix_http_with_timeout(
    socket_path: &Path,
    method: &str,
    path: &str,
    token: Option<&str>,
    extra_headers: &[(String, String)],
    body: Option<&Value>,
    timeout: Duration,
) -> io::Result<(u16, String)> {
    let pipe_name =
        crate::named_pipe::normalize_pipe_name(&socket_path.to_string_lossy()).to_string();
    let (req_bytes, payload) = build_local_http_request(method, path, token, extra_headers, body)?;

    let run_op = move || -> io::Result<(u16, String)> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()?;
        rt.block_on(async move {
            tokio::time::timeout(
                timeout,
                send_named_pipe_http_async(pipe_name, req_bytes, payload),
            )
            .await
            .map_err(|_| {
                io::Error::new(io::ErrorKind::TimedOut, "named pipe HTTP request timed out")
            })?
        })
    };

    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::spawn(run_op)
            .join()
            .map_err(|_| io::Error::other("named pipe HTTP worker thread panicked"))?
    } else {
        run_op()
    }
}

#[cfg(all(not(unix), not(windows)))]
pub fn send_unix_http_with_headers(
    _socket_path: &Path,
    _method: &str,
    _path: &str,
    _token: Option<&str>,
    _extra_headers: &[(String, String)],
    _body: Option<&Value>,
) -> io::Result<(u16, String)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "local IPC transport unavailable on this platform",
    ))
}

#[cfg(all(not(unix), not(windows)))]
pub fn send_unix_http_with_timeout(
    _socket_path: &Path,
    _method: &str,
    _path: &str,
    _token: Option<&str>,
    _extra_headers: &[(String, String)],
    _body: Option<&Value>,
    _timeout: Duration,
) -> io::Result<(u16, String)> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "local IPC transport unavailable on this platform",
    ))
}

pub fn probe_live_daemon(data_dir: &Path) -> Option<DaemonRunMetadata> {
    let meta = DaemonRunMetadata::read(data_dir)?;
    let (status, _) = send_unix_http(
        Path::new(&meta.socket_path),
        "GET",
        "/state",
        meta.token.as_deref(),
        None,
    )
    .ok()?;
    (status == 200).then_some(meta)
}

pub fn query_live_daemon_machine_id(meta: &DaemonRunMetadata) -> Option<String> {
    let (status, body) = send_unix_http(
        Path::new(&meta.socket_path),
        "GET",
        "/state",
        meta.token.as_deref(),
        None,
    )
    .ok()?;
    if status != 200 {
        return None;
    }
    let parsed: Value = serde_json::from_str(&body).ok()?;
    parsed
        .get("machineId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}
