use lody_telemetry::serde_json::{self, Value, json};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

const WIRE_HEADER_LEN: usize = 18;
const WIRE_KIND_RPC_JSON: u8 = 1;
const WIRE_KIND_CLOSE: u8 = 9;
const WIRE_FLAG_FIN: u8 = 0x01;

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "lody-doctor-e2e-{label}-{}-{seq}",
            std::process::id()
        ));
        drop(std::fs::remove_dir_all(&path));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        drop(std::fs::remove_dir_all(&self.path));
    }
}

fn send_rpc_json_frame<W: Write>(stream: &mut W, seq_id: u32, body: &Value) {
    let payload = serde_json::to_vec(body).expect("encode json");
    let payload_len = u32::try_from(payload.len()).expect("len fits u32");
    let mut frame = Vec::with_capacity(WIRE_HEADER_LEN + payload.len());
    frame.push(WIRE_KIND_RPC_JSON);
    frame.push(WIRE_FLAG_FIN);
    frame.extend_from_slice(&seq_id.to_be_bytes());
    frame.extend_from_slice(&0u32.to_be_bytes());
    frame.extend_from_slice(&0u16.to_be_bytes());
    frame.extend_from_slice(&0u16.to_be_bytes());
    frame.extend_from_slice(&payload_len.to_be_bytes());
    frame.extend_from_slice(&payload);
    stream.write_all(&frame).expect("write frame");
    stream.flush().expect("flush frame");
}

#[test]
fn doctor_daemon_offline_reports_cleanly_with_stale_lock_and_redacted_logs() {
    let dir = TempDirGuard::new("offline");
    let logs_dir = dir.path.join("logs");
    let sync_dir = dir.path.join("sync-logs");
    std::fs::create_dir_all(&logs_dir).expect("mkdir logs");
    std::fs::create_dir_all(&sync_dir).expect("mkdir sync-logs");

    let log_file = logs_dir.join("daemon-2026-12-12.jsonl");
    let secret_token = "tok_should_never_leak_doctor_999";
    let line1 = serde_json::to_string(&json!({
        "ts_ms": 1700000000100i64,
        "level": "ERROR",
        "target": "lody_app_server::router",
        "fields": {
            "method": "client/execute",
            "error_class": "actionable",
            "error_code": -32602,
            "message": format!("bad auth Bearer {secret_token}"),
        }
    }))
    .expect("ser jsonl");
    std::fs::write(&log_file, format!("{line1}\n")).expect("write jsonl");
    std::fs::write(sync_dir.join("ws-1.jsonl.zst"), b"zstd-bytes").expect("write sync log");
    std::fs::write(dir.path.join("app-server.lock"), b"999999").expect("write stale lock");
    let missing_sock = dir.path.join("missing.sock");
    std::fs::write(
        dir.path.join("app-server.json"),
        serde_json::to_vec(&json!({
            "transport": "uds",
            "endpoint": missing_sock.display().to_string(),
            "pid": 999999u32,
        }))
        .expect("ser meta"),
    )
    .expect("write meta");

    let bin = env!("CARGO_BIN_EXE_lody");
    let out = Command::new(bin)
        .args(["doctor", "--daemon", "--json"])
        .env("HOME", &dir.path)
        .env("LODY_DATA_DIR", &dir.path)
        .env_remove("LODY_APP_SERVER_SOCKET")
        .env_remove("LODY_APP_SERVER_RUNNER_TOKEN")
        .env_remove("LODY_APP_SERVER_HOST_SECRET")
        .output()
        .expect("run lody doctor --daemon --json");

    assert!(
        out.status.success(),
        "offline doctor should exit 0, stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
    assert!(
        !stdout.contains(secret_token),
        "doctor leaked raw secret in log excerpt: {stdout}"
    );
    let parsed: Value = serde_json::from_str(&stdout).expect("json report");
    assert_eq!(parsed["status"], "offline");
    assert_eq!(parsed["endpoint"]["reachable"], false);
    assert_eq!(parsed["syncLogs"]["fileCount"], 1);
    assert_eq!(parsed["syncLogs"]["persisting"], true);
    assert_eq!(parsed["logs"]["latestPath"], log_file.display().to_string());
    let stale = parsed["staleLocks"].as_array().expect("staleLocks");
    assert!(
        stale
            .iter()
            .any(|s| s.as_str().is_some_and(|p| p.ends_with("app-server.lock")))
    );
    assert_eq!(
        parsed["logs"]["recentErrors"].as_array().map(|a| a.len()),
        Some(1)
    );
}

#[cfg(unix)]
#[test]
fn doctor_daemon_online_queries_debug_snapshot_without_exposing_secrets() {
    use std::os::unix::net::UnixListener;

    let dir = TempDirGuard::new("online");
    std::fs::create_dir_all(dir.path.join("logs")).expect("mkdir logs");
    std::fs::create_dir_all(dir.path.join("sync-logs")).expect("mkdir sync-logs");
    std::fs::write(dir.path.join("sync-logs").join("ws-live.jsonl"), b"{}\n")
        .expect("write sync log");

    let sock_path = dir.path.join("app-server.sock");
    let listener = UnixListener::bind(&sock_path).expect("bind uds");
    let runner_tok = "runner-secret-tok-abc";
    let host_sec = "host-secret-should-not-appear";

    std::fs::write(
        dir.path.join("app-server.json"),
        serde_json::to_vec(&json!({
            "transport": "uds",
            "endpoint": sock_path.display().to_string(),
            "pid": std::process::id(),
            "protocolVersion": 1,
            "agentSubsystemEnabled": true,
        }))
        .expect("ser meta"),
    )
    .expect("write app-server.json");

    let server_data_dir = dir.path.clone();
    let server_thread = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().expect("accept");
        drop(stream.set_read_timeout(Some(Duration::from_secs(3))));
        loop {
            let mut hdr = [0u8; WIRE_HEADER_LEN];
            if stream.read_exact(&mut hdr).is_err() {
                break;
            }
            let kind = hdr[0];
            let header_len = u16::from_be_bytes([hdr[12], hdr[13]]) as usize;
            let payload_len = u32::from_be_bytes([hdr[14], hdr[15], hdr[16], hdr[17]]) as usize;
            if header_len > 0 {
                let mut h = vec![0u8; header_len];
                stream.read_exact(&mut h).expect("read h");
            }
            let mut payload = vec![0u8; payload_len];
            if payload_len > 0 {
                stream.read_exact(&mut payload).expect("read p");
            }
            if kind == WIRE_KIND_CLOSE {
                break;
            }
            if kind != WIRE_KIND_RPC_JSON {
                continue;
            }
            let msg: Value = serde_json::from_slice(&payload).expect("rpc json");
            let Some(method) = msg.get("method").and_then(Value::as_str) else {
                continue;
            };
            if method == "initialize" {
                assert_eq!(msg["params"]["role"], "agent_runner");
                assert_eq!(msg["params"]["token"], runner_tok);
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": msg["id"],
                    "result": {
                        "protocolVersion": 1,
                        "serverInfo": { "name": "lody-app-server", "version": "0.1.0" },
                        "negotiatedCapabilities": ["raw-pipe-v1"],
                        "epoch": null
                    }
                });
                send_rpc_json_frame(&mut stream, 1, &resp);
            } else if method == "daemon/debug-snapshot" {
                let resp = json!({
                    "jsonrpc": "2.0",
                    "id": msg["id"],
                    "result": {
                        "version": "0.1.0",
                        "pid": std::process::id(),
                        "uptimeMs": 4200,
                        "dataDir": server_data_dir.display().to_string(),
                        "activeConnections": [{
                            "connId": "conn-1",
                            "role": "agent_runner",
                            "connectedMs": 100,
                            "outboundQueuedBytes": 0,
                            "lastAckSeq": 2
                        }],
                        "activeHostEpoch": 3,
                        "agentSubsystemEnabled": true,
                        "activeAgentTurns": 1,
                        "syncLogDir": server_data_dir.join("sync-logs").display().to_string(),
                        "syncLogFiles": [{
                            "name": "ws-live.jsonl",
                            "sizeBytes": 3,
                            "modifiedMs": 1700000000000i64
                        }],
                        "recentEvents": [{
                            "tsMs": 1700000000000i64,
                            "component": "rpc",
                            "event": "daemon/debug-snapshot",
                            "summary": "ok"
                        }]
                    }
                });
                send_rpc_json_frame(&mut stream, 2, &resp);
                break;
            }
        }
    });

    let bin = env!("CARGO_BIN_EXE_lody");
    let out = Command::new(bin)
        .args(["doctor", "--daemon", "--json"])
        .env("HOME", &dir.path)
        .env("LODY_DATA_DIR", &dir.path)
        .env("LODY_APP_SERVER_RUNNER_TOKEN", runner_tok)
        .env("LODY_APP_SERVER_HOST_SECRET", host_sec)
        .env_remove("LODY_APP_SERVER_SOCKET")
        .output()
        .expect("run online doctor");
    server_thread.join().expect("join server");

    assert!(
        out.status.success(),
        "online doctor exited with {:?}, stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
    assert!(
        !stdout.contains(runner_tok),
        "runner token leaked in stdout"
    );
    assert!(!stdout.contains(host_sec), "host secret leaked in stdout");

    let parsed: Value = serde_json::from_str(&stdout).expect("json report");
    assert_eq!(parsed["status"], "online");
    assert_eq!(parsed["endpoint"]["reachable"], true);
    assert_eq!(parsed["snapshotStatus"], "ok");
    assert_eq!(parsed["snapshot"]["activeHostEpoch"], 3);
    assert_eq!(parsed["snapshot"]["activeAgentTurns"], 1);
    assert_eq!(
        parsed["snapshot"]["activeConnections"][0]["connId"],
        "conn-1"
    );
    assert_eq!(parsed["syncLogs"]["fileCount"], 1);
}

#[test]
fn doctor_daemon_human_output_renders_offline_summary() {
    let dir = TempDirGuard::new("human-offline");
    let bin = env!("CARGO_BIN_EXE_lody");
    let out = Command::new(bin)
        .args(["doctor", "--daemon"])
        .env("HOME", &dir.path)
        .env("LODY_DATA_DIR", &dir.path)
        .env_remove("LODY_APP_SERVER_SOCKET")
        .env_remove("LODY_APP_SERVER_RUNNER_TOKEN")
        .env_remove("LODY_APP_SERVER_HOST_SECRET")
        .output()
        .expect("run lody doctor --daemon");
    assert!(out.status.success());
    let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
    assert!(stdout.contains("Lody Daemon Doctor: OFFLINE"), "{stdout}");
    assert!(stdout.contains(&dir.path.display().to_string()), "{stdout}");
}

#[test]
fn a2_6_doctor_tail_log_handles_multibyte_utf8_at_512kib_boundary() {
    const TAIL_BYTES: usize = 512 * 1024;
    let dir = TempDirGuard::new("utf8-boundary");
    let logs_dir = dir.path.join("logs");
    let sync_dir = dir.path.join("sync-logs");
    std::fs::create_dir_all(&logs_dir).expect("mkdir logs");
    std::fs::create_dir_all(&sync_dir).expect("mkdir sync-logs");

    // Tail content after the split boundary: must be < 512 KiB and end with an ERROR line.
    let boundary_suffix = "\"}}\n";
    let tail_error_line = serde_json::to_string(&json!({
        "ts_ms": 1700000000999i64,
        "level": "ERROR",
        "target": "lody_app_server::router",
        "fields": {
            "method": "client/execute",
            "error_class": "actionable",
            "error_code": -32000,
            "message": "tail error after utf8 boundary",
        }
    }))
    .expect("ser tail error");
    let tail_after_boundary = format!("{boundary_suffix}{tail_error_line}\n");
    assert!(tail_after_boundary.len() < TAIL_BYTES);

    // Place 3-byte UTF-8 ellipsis '…' (\u{2026} = [0xE2, 0x80, 0xA6]) so `len - 512 KiB`
    // lands on byte index 1 inside '…' (leaving [0x80, 0xA6] at the start of the tail slice).
    let ellipsis = "\u{2026}";
    let tail_padding_len = TAIL_BYTES - 2 - tail_after_boundary.len();
    let tail_padding = "p".repeat(tail_padding_len);
    let filler_line = format!(
        "{{\"ts_ms\":1700000000001,\"level\":\"INFO\",\"fields\":{{\"message\":\"{}\"}}}}\n",
        "f".repeat(8 * 1024)
    );
    let boundary_line_prefix =
        "{\"ts_ms\":1700000000100,\"level\":\"INFO\",\"fields\":{\"message\":\"";
    let log_bytes =
        format!("{filler_line}{boundary_line_prefix}{ellipsis}{tail_padding}{tail_after_boundary}");
    let len = log_bytes.len();
    assert!(len > TAIL_BYTES);
    let seek_pos = len - TAIL_BYTES;
    assert_eq!(
        &log_bytes.as_bytes()[seek_pos..seek_pos + 2],
        &[0x80, 0xA6],
        "seek boundary must split inside 3-byte UTF-8 ellipsis"
    );

    let log_file = logs_dir.join("daemon-2026-12-12.jsonl");
    std::fs::write(&log_file, log_bytes.as_bytes()).expect("write jsonl");

    let bin = env!("CARGO_BIN_EXE_lody");
    let out = Command::new(bin)
        .args(["doctor", "--daemon", "--json"])
        .env("HOME", &dir.path)
        .env("LODY_DATA_DIR", &dir.path)
        .env_remove("LODY_APP_SERVER_SOCKET")
        .env_remove("LODY_APP_SERVER_RUNNER_TOKEN")
        .env_remove("LODY_APP_SERVER_HOST_SECRET")
        .output()
        .expect("run lody doctor --daemon --json");

    assert!(
        out.status.success(),
        "doctor exited with {:?}, stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
    let parsed: Value = serde_json::from_str(&stdout).expect("json report");
    let recent_errors = parsed["logs"]["recentErrors"]
        .as_array()
        .expect("recentErrors array");
    assert_eq!(
        recent_errors.len(),
        1,
        "expected tail error despite mid-UTF-8 512 KiB seek, got: {parsed}"
    );
    assert_eq!(
        recent_errors[0]["message"],
        "tail error after utf8 boundary"
    );
}
