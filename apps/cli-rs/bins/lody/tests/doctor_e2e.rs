use lody_telemetry::serde_json::{self, Value, json};
#[cfg(unix)]
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(unix)]
use std::time::Duration;

#[cfg(unix)]
const WIRE_HEADER_LEN: usize = 18;
#[cfg(unix)]
const WIRE_KIND_RPC_JSON: u8 = 1;
#[cfg(unix)]
const WIRE_KIND_CLOSE: u8 = 9;
#[cfg(unix)]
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

#[cfg(unix)]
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
            "op": "client/execute",
            "error_class": "actionable",
            "error_code": -32602,
            "workspaceId": "legacy-workspace",
            "turnId": "legacy-turn",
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
    let errors = parsed["logs"]["recentErrors"]
        .as_array()
        .expect("recentErrors");
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0]["method"], "client/execute");
    assert_eq!(errors[0]["errorCode"], -32602);
    assert_eq!(errors[0]["workspaceId"], "legacy-workspace");
    assert_eq!(errors[0]["turnId"], "legacy-turn");
    assert_eq!(errors[0]["message"], "bad auth Bearer [REDACTED]");
}

#[test]
fn doctor_daemon_reports_redacted_fields_from_the_jsonl_writer() {
    use lody_telemetry::{TelemetryConfig, init_telemetry, tracing};
    use std::sync::Arc;

    let dir = TempDirGuard::new("jsonl-writer");
    let token = "synthetic_doctor_jsonl_secret_12345";
    let telemetry = init_telemetry(TelemetryConfig {
        log_dir: Some(dir.path.join("logs")),
        now_epoch_ms: Some(Arc::new(|| 1_797_027_200_000)),
        ..TelemetryConfig::default()
    });
    tracing::warn!(
        target: "lody_runtime::session",
        method = "session/new",
        error_code = "ACP_UNAVAILABLE",
        workspace_id = "workspace-xyz",
        turn_id = "turn-abc",
        "failed ACP request with Bearer {token}"
    );
    drop(telemetry);

    let out = Command::new(env!("CARGO_BIN_EXE_lody"))
        .args(["doctor", "--daemon", "--json"])
        .env("HOME", &dir.path)
        .env("LODY_DATA_DIR", &dir.path)
        .env_remove("LODY_APP_SERVER_SOCKET")
        .output()
        .expect("run lody doctor --daemon --json");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
    assert!(!stdout.contains(token), "doctor leaked a token");
    let report: Value = serde_json::from_str(&stdout).expect("json report");
    let errors = report["logs"]["recentErrors"]
        .as_array()
        .expect("recentErrors");
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0]["level"], "WARN");
    assert_eq!(errors[0]["method"], "session/new");
    assert_eq!(errors[0]["errorCode"], "ACP_UNAVAILABLE");
    assert_eq!(errors[0]["workspaceId"], "workspace-xyz");
    assert_eq!(errors[0]["turnId"], "turn-abc");
    assert_eq!(
        errors[0]["message"],
        "failed ACP request with Bearer [REDACTED]"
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

#[cfg(unix)]
fn doctor_daemon_workspace_report(state: Value, messages: &[&str]) -> Value {
    use lody_entry::DaemonRunMetadata;
    use std::io::{BufRead, BufReader};
    use std::os::unix::net::{UnixListener, UnixStream};

    let dir = TempDirGuard::new("ws");
    let socket = dir.path.join("probe.sock");
    let listener = UnixListener::bind(&socket).expect("bind daemon probe");
    let metadata_path = DaemonRunMetadata::file_path(&dir.path);
    std::fs::create_dir_all(metadata_path.parent().expect("run directory")).expect("mkdir run");
    let ipc_token = "synthetic-doctor-ipc-secret";
    let credentials = "synthetic-doctor-cloud-secret";
    std::fs::write(
        metadata_path,
        serde_json::to_vec(&DaemonRunMetadata {
            pid: std::process::id(),
            socket_path: socket.display().to_string(),
            control_socket_path: String::new(),
            version: "test".into(),
            started_at: "2026-12-12T00:00:00Z".into(),
            token: Some(ipc_token.into()),
            data_plane_socket_path: None,
            terminal_socket_path: None,
            paired_workspace: None,
        })
        .expect("serialize metadata"),
    )
    .expect("write daemon metadata");
    std::fs::write(
        dir.path.join("credentials.json"),
        json!({"token": credentials}).to_string(),
    )
    .expect("write credentials");
    std::fs::write(
        dir.path.join("workspace-catalog.json"),
        json!({"workspaces": [{"workspaceId": "ws-1"}, {"workspaceId": "ws-2"}]}).to_string(),
    )
    .expect("write catalog");
    let log_dir = dir.path.join("logs");
    std::fs::create_dir(&log_dir).expect("mkdir logs");
    let mut log = std::fs::File::create(log_dir.join("daemon-test.jsonl")).expect("create log");
    for message in messages {
        writeln!(
            log,
            "{}",
            json!({"level": "WARN", "fields": {"message": message}})
        )
        .expect("write warning");
    }

    let server = std::thread::spawn(move || {
        let state = state.to_string();
        loop {
            let (mut stream, _) = listener.accept().expect("accept daemon probe");
            let mut reader = BufReader::new(&mut stream);
            let mut request = String::new();
            if reader.read_line(&mut request).expect("read request") == 0 {
                break;
            }
            let body = match request.split_whitespace().nth(1) {
                Some("/healthz") => r#"{"ok":true}"#,
                Some("/state") => &state,
                _ => panic!("unexpected daemon probe: {request}"),
            };
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).expect("read header") == 0 || header == "\r\n" {
                    break;
                }
            }
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .expect("write daemon response");
        }
    });

    let out = Command::new(env!("CARGO_BIN_EXE_lody"))
        .args(["doctor", "--daemon", "--json"])
        .env("HOME", &dir.path)
        .env("LODY_DATA_DIR", &dir.path)
        .env_remove("LODY_APP_SERVER_SOCKET")
        .output()
        .expect("run doctor");
    drop(UnixStream::connect(socket).expect("stop probe server"));
    server.join().expect("join probe server");

    let stderr = String::from_utf8(out.stderr).expect("utf8 stderr");
    assert!(out.status.success(), "{stderr}");
    let stdout = String::from_utf8(out.stdout).expect("utf8 stdout");
    for secret in [credentials, ipc_token] {
        assert!(!stdout.contains(secret) && !stderr.contains(secret));
    }
    let report: Value = serde_json::from_str(&stdout).expect("json report");
    assert_eq!(report["status"], "online");
    assert_eq!(report["snapshotStatus"], "ok");
    let summary = &report["workspaces"];
    assert_eq!(summary["cloudConfigured"], true);
    assert_eq!(summary["catalogCount"], 2);
    summary.clone()
}

#[cfg(unix)]
#[test]
fn doctor_daemon_warns_when_cloud_is_configured_with_no_mounted_workspaces() {
    let summary = doctor_daemon_workspace_report(
        json!({"mountedWorkspaces": []}),
        &[
            "skipping workspace that is not safe for plaintext cloud mount",
            "workspace remote sync degraded",
        ],
    );
    assert_eq!(summary["mountedCount"], 0);
    let codes: Vec<_> = summary["warnings"]
        .as_array()
        .expect("warnings array")
        .iter()
        .map(|warning| warning["code"].as_str().expect("warning code"))
        .collect();
    assert_eq!(
        codes,
        [
            "no_workspaces_mounted",
            "workspace_mount_skipped",
            "workspace_sync_degraded",
        ]
    );
}

#[cfg(unix)]
#[test]
fn doctor_daemon_reports_mounted_workspaces_without_a_zero_mount_warning() {
    let summary = doctor_daemon_workspace_report(json!({"mountedWorkspaces": ["ws-1"]}), &[]);
    assert_eq!(summary["mountedCount"], 1);
    assert_eq!(summary["warnings"], json!([]));
}

#[cfg(unix)]
#[test]
fn doctor_daemon_warns_when_cloud_mount_count_is_unavailable() {
    let summary = doctor_daemon_workspace_report(json!({"phase": "running"}), &[]);
    assert_eq!(summary["mountedCount"], Value::Null);
    assert_eq!(
        summary["warnings"][0]["code"],
        "workspace_mount_count_unavailable"
    );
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

#[cfg(unix)]
#[test]
fn roost_idle_steer_takes_ownership_over_machine_rpc_and_prevents_replay_across_retry_and_restart()
{
    use lody_engine::LoroEngineHub;
    use lody_entry::{DaemonRunMetadata, probe_live_daemon, send_unix_http};
    use lody_ports::{DataPlaneRoom, DataPlaneSyncPort as _, MachineId, WorkspaceId};
    use std::collections::BTreeMap;
    use std::path::Path;
    use std::process::Stdio;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("build tokio runtime");

    fn build_scripted_acp_bin() -> PathBuf {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let cli_rs_dir = manifest_dir
            .join("../..")
            .canonicalize()
            .expect("apps/cli-rs dir");
        let lody_bin = Path::new(env!("CARGO_BIN_EXE_lody"));
        let profile_dir = lody_bin.parent().expect("bin profile dir");
        let acp_bin = profile_dir.join(if cfg!(windows) {
            "lody-scripted-acp.exe"
        } else {
            "lody-scripted-acp"
        });
        if !acp_bin.exists() {
            let mut cmd = Command::new(env!("CARGO"));
            cmd.current_dir(&cli_rs_dir)
                .args(["build", "--locked", "-p", "lody-scripted-acp"]);
            if profile_dir.file_name().and_then(|n| n.to_str()) == Some("release") {
                cmd.arg("--release");
            }
            let status = cmd.status().expect("cargo build scripted-acp");
            assert!(status.success(), "cargo build lody-scripted-acp failed");
        }
        assert!(acp_bin.exists(), "missing scripted acp at {:?}", acp_bin);
        acp_bin
    }

    struct LocalDaemonChild {
        child: std::process::Child,
        data_dir: PathBuf,
    }

    impl Drop for LocalDaemonChild {
        fn drop(&mut self) {
            if let Some(meta) = DaemonRunMetadata::read(&self.data_dir) {
                drop(send_unix_http(
                    Path::new(&meta.control_socket_path),
                    "POST",
                    "/daemon-shutdown",
                    meta.token.as_deref(),
                    Some(&json!({})),
                ));
            }
            drop(self.child.kill());
            drop(self.child.wait());
        }
    }

    fn spawn_local_daemon(
        rt: &tokio::runtime::Runtime,
        lody_bin: &Path,
        home_dir: &Path,
        data_dir: &Path,
    ) -> (LocalDaemonChild, DaemonRunMetadata) {
        let child = Command::new(lody_bin)
            .args(["daemon", "run"])
            .env("HOME", home_dir)
            .env("LODY_DATA_DIR", data_dir)
            .env("LODY_PLATFORM", "local")
            .env_remove("LODY_APP_SERVER_SOCKET")
            .env_remove("LODY_APP_SERVER_RUNNER_TOKEN")
            .env_remove("LODY_APP_SERVER_HOST_SECRET")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn lody daemon");
        let guard = LocalDaemonChild {
            child,
            data_dir: data_dir.to_path_buf(),
        };
        let meta = rt
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(15), async {
                    loop {
                        if let Some(m) = probe_live_daemon(data_dir) {
                            return m;
                        }
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                })
                .await
            })
            .expect("daemon did not become ready");
        (guard, meta)
    }

    let acp_bin = build_scripted_acp_bin();
    let lody_bin = Path::new(env!("CARGO_BIN_EXE_lody"));
    let sandbox = TempDirGuard::new("roost-idle-steer");
    let home_dir = sandbox.path.join("home");
    let data_dir = sandbox.path.join("data");
    let project_dir = sandbox.path.join("project");
    std::fs::create_dir_all(&home_dir).expect("mkdir home");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");
    std::fs::create_dir_all(&project_dir).expect("mkdir project");
    let event_log = sandbox.path.join("acp-events.jsonl");

    let machine_id = "m-roost-idle-steer";
    let restore = Command::new(lody_bin)
        .args(["machine", "restore-id", machine_id, "--json"])
        .env("HOME", &home_dir)
        .env("LODY_DATA_DIR", &data_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("restore machine id");
    assert!(restore.status.success(), "restore-id failed");

    let ws_id = "local";
    let sid = "s-roost-idle-steer";
    let user_id = "u-roost-e2e";
    let cfg_id = "cfg-roost-e2e";
    let proj_id = "proj-roost-e2e";

    {
        let hub = LoroEngineHub::open_dir(&data_dir, MachineId(machine_id.to_string()))
            .expect("open LoroEngineHub");
        let ws = WorkspaceId(ws_id.to_string());
        let mf = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{ws_id}:mf:{machine_id}"),
        };
        hub.flock_put_batch(
            &ws,
            &mf,
            &[(
                &["localProject", proj_id],
                &json!({
                    "id": proj_id,
                    "name": "roost-proj",
                    "path": project_dir,
                    "rootPath": project_dir,
                }),
            )],
        )
        .expect("seed project");
        let save_res = hub
            .control_machine_agents(
                &ws,
                json!({
                    "action": "save",
                    "expectedRevision": Value::Null,
                    "operationId": "00000000-0000-4000-8000-000000000001",
                    "config": {
                        "id": cfg_id,
                        "machineId": machine_id,
                        "name": "Scripted Mock",
                        "cliType": "custom",
                        "agentType": "mock-parity-v2",
                        "customAcp": {
                            "command": acp_bin,
                            "args": [&event_log],
                        },
                        "env": {},
                    },
                }),
            )
            .expect("seed agent config");
        assert_eq!(save_res["ok"], true, "{save_res}");
        let meta_fields = BTreeMap::from([
            ("id".to_string(), json!(sid)),
            ("machineId".to_string(), json!(machine_id)),
            ("userId".to_string(), json!(user_id)),
            ("cliType".to_string(), json!("custom")),
            ("agentType".to_string(), json!("mock-parity-v2")),
            ("agentConfigId".to_string(), json!(cfg_id)),
            ("isArchived".to_string(), json!(false)),
            ("createdAt".to_string(), json!("2026-12-13T00:00:00.000Z")),
            ("status".to_string(), json!({ "type": "idle" })),
            ("historyBackend".to_string(), json!("roost")),
            (
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": proj_id,
                    "path": project_dir,
                }),
            ),
        ]);
        let session_room_key = format!("session-{sid}");
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["e", session_room_key.as_str()], &json!(true))],
        )
        .expect("seed meta existence");
        hub.update_loro_session_meta_fields(&ws, sid, &meta_fields)
            .expect("seed roost session meta");
    }

    let (daemon_guard, meta) = spawn_local_daemon(&rt, lody_bin, &home_dir, &data_dir);
    let control_sock = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    let mrpc = |method: &str, params: Value| -> (u16, Value) {
        let (code, body) = send_unix_http(
            control_sock,
            "POST",
            "/machine-rpc",
            tok,
            Some(&json!({
                "method": method,
                "machineId": machine_id,
                "workspaceId": ws_id,
                "params": params,
            })),
        )
        .expect("send machine-rpc");
        let parsed: Value = serde_json::from_str(&body).expect("parse rpc json");
        (code, parsed)
    };

    let read_history = || -> Vec<Value> {
        let (code, parsed) = mrpc(
            "session/history-read",
            json!({
                "sessionId": sid,
                "query": { "kind": "readAll" },
            }),
        );
        assert_eq!(code, 200, "history-read: {parsed}");
        assert_eq!(parsed["ok"], true, "history-read: {parsed}");
        parsed["result"]["result"]
            .as_array()
            .cloned()
            .expect("history array")
    };

    let wait_turn_handled = |turn_id: &str| -> Value {
        rt.block_on(async {
            tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    let entries = read_history();
                    let user_done = entries.iter().any(|e| {
                        e["id"] == turn_id && e["role"] == "user" && e["status"] == "handled"
                    });
                    let asst = entries.iter().find(|e| {
                        e["role"] == "assistant"
                            && e["userTurnId"] == turn_id
                            && e["finished"] == true
                    });
                    if user_done && let Some(a) = asst {
                        return a.clone();
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
        })
        .unwrap_or_else(|_| panic!("turn {turn_id} did not settle to handled"))
    };

    // 1. Ordinary turn 1 completes.
    let ord1_cfg = json!({
        "prompt": "[SCRIPTED:MARKER:ord-1] ordinary one",
        "cliType": "custom",
        "agentType": "mock-parity-v2",
        "agentConfigId": cfg_id,
    });
    let (w1_code, w1_res) = mrpc(
        "session/history-write",
        json!({
            "sessionId": sid,
            "operation": "accept_input_and_dispatch",
            "payload": {
                "entry": {
                    "id": "ord-1",
                    "role": "user",
                    "userId": user_id,
                    "timestamp": "2026-12-13T00:00:01.000Z",
                    "status": "pending",
                    "items": [{ "type": "text", "text": "[SCRIPTED:MARKER:ord-1] ordinary one" }],
                    "inputConfig": ord1_cfg,
                }
            }
        }),
    );
    assert_eq!(w1_code, 200, "{w1_res}");
    assert_eq!(w1_res["ok"], true, "{w1_res}");
    let asst1 = wait_turn_handled("ord-1");
    let asst1_id = asst1["id"].as_str().expect("assistant 1 id").to_string();

    // 2. Write Roost user entry with status = pending_apply, then send session/steer while idle.
    let steer_turn_id = "steer-idle-2";
    let steer_cfg = json!({
        "prompt": "[SCRIPTED:MARKER:steer-idle-2] steer while idle two",
        "cliType": "custom",
        "agentType": "mock-parity-v2",
        "agentConfigId": cfg_id,
    });
    let (w2_code, w2_res) = mrpc(
        "session/history-write",
        json!({
            "sessionId": sid,
            "operation": "append",
            "payload": {
                "entry": {
                    "id": steer_turn_id,
                    "role": "user",
                    "userId": user_id,
                    "timestamp": "2026-12-13T00:00:02.000Z",
                    "status": "pending_apply",
                    "read": false,
                    "items": [{ "type": "text", "text": "[SCRIPTED:MARKER:steer-idle-2] steer while idle two" }],
                    "inputConfig": steer_cfg,
                }
            }
        }),
    );
    assert_eq!(w2_code, 200, "{w2_res}");
    assert_eq!(w2_res["ok"], true, "{w2_res}");

    let steer_params = json!({
        "sessionId": sid,
        "expectedTurnId": asst1_id,
        "userTurnId": steer_turn_id,
        "userId": user_id,
        "timestamp": "2026-12-13T00:00:02.000Z",
        "inputConfig": steer_cfg,
    });
    let (s1_code, s1_res) = mrpc("session/steer", steer_params.clone());
    assert_eq!(s1_code, 200, "{s1_res}");
    assert_eq!(s1_res["ok"], true, "{s1_res}");
    assert_eq!(s1_res["result"]["applied"], false, "{s1_res}");
    assert_eq!(
        s1_res["result"]["disposition"], "no-active-turn",
        "{s1_res}"
    );
    assert_eq!(
        s1_res["result"]["recoveryOwned"], true,
        "Roost idle steer must return recoveryOwned=true: {s1_res}"
    );

    // Retry the exact same userTurnId while recovery is in progress / after.
    let (s2_code, s2_res) = mrpc("session/steer", steer_params.clone());
    assert_eq!(s2_code, 200, "{s2_res}");
    assert_eq!(s2_res["result"]["recoveryOwned"], true, "{s2_res}");

    wait_turn_handled(steer_turn_id);

    // 3. Ordinary turn 3 runs after the recovered idle steer.
    let (w3_code, w3_res) = mrpc(
        "session/history-write",
        json!({
            "sessionId": sid,
            "operation": "accept_input_and_dispatch",
            "payload": {
                "entry": {
                    "id": "ord-3",
                    "role": "user",
                    "userId": user_id,
                    "timestamp": "2026-12-13T00:00:03.000Z",
                    "status": "pending",
                    "items": [{ "type": "text", "text": "[SCRIPTED:MARKER:ord-3] ordinary three" }],
                    "inputConfig": {
                        "prompt": "[SCRIPTED:MARKER:ord-3] ordinary three",
                        "cliType": "custom",
                        "agentType": "mock-parity-v2",
                        "agentConfigId": cfg_id,
                    },
                }
            }
        }),
    );
    assert_eq!(w3_code, 200, "{w3_res}");
    assert_eq!(w3_res["ok"], true, "{w3_res}");
    wait_turn_handled("ord-3");

    // 3b. Verify /session-control local route (omitting workspaceId) also owns recovery for Roost idle steer.
    let sc_steer_id = "steer-sc-idle-4";
    let sc_cfg = json!({
        "prompt": "[SCRIPTED:MARKER:steer-sc-idle-4] sc idle steer",
        "cliType": "custom",
        "agentType": "mock-parity-v2",
        "agentConfigId": cfg_id,
    });
    let (w4_code, w4_res) = mrpc(
        "session/history-write",
        json!({
            "sessionId": sid,
            "operation": "append",
            "payload": {
                "entry": {
                    "id": sc_steer_id,
                    "role": "user",
                    "userId": user_id,
                    "timestamp": "2026-12-13T00:00:04.000Z",
                    "status": "pending_apply",
                    "read": false,
                    "items": [{ "type": "text", "text": "[SCRIPTED:MARKER:steer-sc-idle-4] sc idle steer" }],
                    "inputConfig": sc_cfg,
                }
            }
        }),
    );
    assert_eq!(w4_code, 200, "{w4_res}");
    let (sc_code, sc_body) = send_unix_http(
        control_sock,
        "POST",
        "/session-control",
        tok,
        Some(&json!({
            "type": "session/steer",
            "sessionId": sid,
            "expectedTurnId": "assistant-ord-3",
            "userTurnId": sc_steer_id,
            "userId": user_id,
            "timestamp": "2026-12-13T00:00:04.000Z",
            "inputConfig": sc_cfg,
        })),
    )
    .expect("send session-control steer");
    assert_eq!(sc_code, 200, "{sc_body}");
    let sc_res: Value = serde_json::from_str(&sc_body).expect("parse session-control steer");
    assert_eq!(sc_res["ok"], true, "{sc_body}");
    assert_eq!(sc_res["responses"][0]["applied"], false, "{sc_body}");
    assert_eq!(
        sc_res["responses"][0]["disposition"], "no-active-turn",
        "{sc_body}"
    );
    assert_eq!(sc_res["responses"][0]["recoveryOwned"], true, "{sc_body}");
    wait_turn_handled(sc_steer_id);

    // 4. Restart daemon, retry the settled steer ID again, and confirm no replay or extra turns.
    drop(daemon_guard);
    let (_daemon_guard_2, meta2) = spawn_local_daemon(&rt, lody_bin, &home_dir, &data_dir);
    let (s3_code, s3_body) = send_unix_http(
        Path::new(&meta2.control_socket_path),
        "POST",
        "/machine-rpc",
        meta2.token.as_deref(),
        Some(&json!({
            "method": "session/steer",
            "machineId": machine_id,
            "workspaceId": ws_id,
            "params": steer_params,
        })),
    )
    .expect("retry steer after restart");
    assert_eq!(s3_code, 200, "{s3_body}");
    let s3_res: Value = serde_json::from_str(&s3_body).expect("parse s3");
    assert_eq!(s3_res["result"]["applied"], false, "{s3_res}");
    assert_eq!(s3_res["result"]["recoveryOwned"], true, "{s3_res}");

    let (_, h_after_body) = send_unix_http(
        Path::new(&meta2.control_socket_path),
        "POST",
        "/machine-rpc",
        meta2.token.as_deref(),
        Some(&json!({
            "method": "session/history-read",
            "machineId": machine_id,
            "workspaceId": ws_id,
            "params": {
                "sessionId": sid,
                "query": { "kind": "readAll" },
            },
        })),
    )
    .expect("read history after restart");
    let h_after: Value = serde_json::from_str(&h_after_body).expect("parse history after");
    let entries = h_after["result"]["result"].as_array().expect("entries");
    let user_ids: Vec<&str> = entries
        .iter()
        .filter(|e| e["role"] == "user")
        .filter_map(|e| e["id"].as_str())
        .collect();
    assert_eq!(user_ids, ["ord-1", steer_turn_id, "ord-3", sc_steer_id]);
    for (tid, expected_reply) in [
        ("ord-1", "Handled directive: MARKER:ord-1"),
        (steer_turn_id, "Handled directive: MARKER:steer-idle-2"),
        ("ord-3", "Handled directive: MARKER:ord-3"),
        (sc_steer_id, "Handled directive: MARKER:steer-sc-idle-4"),
    ] {
        assert_eq!(
            entries
                .iter()
                .filter(|e| e["role"] == "user" && e["id"] == tid && e["status"] == "handled")
                .count(),
            1,
            "expected one handled user entry for {tid}: {entries:?}"
        );
        let assistants: Vec<&Value> = entries
            .iter()
            .filter(|e| e["role"] == "assistant" && e["userTurnId"] == tid && e["finished"] == true)
            .collect();
        assert_eq!(
            assistants.len(),
            1,
            "expected one finished assistant reply for {tid}: {entries:?}"
        );
        let reply_text = assistants[0]["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|i| i["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            reply_text.contains(expected_reply),
            "expected assistant reply for {tid} to contain {expected_reply:?}, got {reply_text:?}"
        );
    }

    let raw_events = std::fs::read_to_string(&event_log).expect("read scripted acp event log");
    let prompt_ends = raw_events
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|e| e["event"] == "prompt-end" && e["mode"] != "title")
        .count();
    assert_eq!(
        prompt_ends, 4,
        "each of the 4 turns must reach ACP exactly once: {raw_events}"
    );
}

#[cfg(unix)]
#[test]
fn managed_stdin_eof_exits_cleanly_while_standalone_stdin_null_stays_running() {
    use lody_entry::{DaemonRunMetadata, probe_live_daemon, send_unix_http};
    use std::path::Path;
    use std::process::Stdio;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .expect("build tokio runtime");
    let lody_bin = Path::new(env!("CARGO_BIN_EXE_lody"));

    struct GuardedChild {
        child: std::process::Child,
        data_dir: PathBuf,
    }
    impl Drop for GuardedChild {
        fn drop(&mut self) {
            if let Some(meta) = DaemonRunMetadata::read(&self.data_dir) {
                drop(send_unix_http(
                    Path::new(&meta.control_socket_path),
                    "POST",
                    "/daemon-shutdown",
                    meta.token.as_deref(),
                    Some(&json!({})),
                ));
            }
            drop(self.child.kill());
            drop(self.child.wait());
        }
    }

    // 1. Standalone `lody start` with stdin = Stdio::null() MUST NOT self-exit.
    let standalone_sandbox = TempDirGuard::new("standalone-stdin-null");
    let standalone_home = standalone_sandbox.path.join("home");
    let standalone_data = standalone_sandbox.path.join("data");
    std::fs::create_dir_all(&standalone_home).expect("mkdir standalone home");
    std::fs::create_dir_all(&standalone_data).expect("mkdir standalone data");

    let mut standalone = GuardedChild {
        child: Command::new(lody_bin)
            .args(["start"])
            .env("HOME", &standalone_home)
            .env("LODY_DATA_DIR", &standalone_data)
            .env("LODY_PLATFORM", "local")
            .env("LODY_MCP_HTTP_DISABLED", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn standalone lody start"),
        data_dir: standalone_data.clone(),
    };
    let standalone_meta = rt
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    if let Some(m) = probe_live_daemon(&standalone_data) {
                        return m;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
        })
        .expect("standalone daemon did not become ready");
    assert!(
        standalone_meta.terminal_socket_path.is_some(),
        "standalone daemon.json must publish terminalSocketPath"
    );
    assert!(
        standalone
            .child
            .try_wait()
            .expect("try_wait standalone")
            .is_none(),
        "standalone daemon with stdin=null must remain alive"
    );
    let (health_status, _) = send_unix_http(
        Path::new(&standalone_meta.socket_path),
        "GET",
        "/healthz",
        standalone_meta.token.as_deref(),
        None,
    )
    .expect("standalone /healthz");
    assert_eq!(health_status, 200);

    let (shutdown_status, _) = send_unix_http(
        Path::new(&standalone_meta.control_socket_path),
        "POST",
        "/daemon-shutdown",
        standalone_meta.token.as_deref(),
        Some(&json!({})),
    )
    .expect("standalone /daemon-shutdown");
    assert_eq!(shutdown_status, 200);
    let standalone_exit = rt
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Some(status) = standalone.child.try_wait().expect("poll standalone exit")
                    {
                        return status;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
        })
        .expect("standalone daemon did not exit after /daemon-shutdown");
    assert!(
        standalone_exit.success(),
        "standalone daemon exit must succeed"
    );

    // 2. Managed `lody start --exit-on-stdin-eof` with piped stdin exits cleanly when parent closes pipe.
    let managed_sandbox = TempDirGuard::new("managed-stdin-eof");
    let managed_home = managed_sandbox.path.join("home");
    let managed_data = managed_sandbox.path.join("data");
    std::fs::create_dir_all(&managed_home).expect("mkdir managed home");
    std::fs::create_dir_all(&managed_data).expect("mkdir managed data");

    let mut managed = GuardedChild {
        child: Command::new(lody_bin)
            .args(["start", "--exit-on-stdin-eof"])
            .env("HOME", &managed_home)
            .env("LODY_DATA_DIR", &managed_data)
            .env("LODY_PLATFORM", "local")
            .env("LODY_MCP_HTTP_DISABLED", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn managed lody start --exit-on-stdin-eof"),
        data_dir: managed_data.clone(),
    };
    let managed_meta = rt
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(15), async {
                loop {
                    if let Some(m) = probe_live_daemon(&managed_data) {
                        return m;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
        })
        .expect("managed daemon did not become ready");
    assert!(
        managed
            .child
            .try_wait()
            .expect("try_wait managed")
            .is_none(),
        "managed daemon must stay alive while parent stdin pipe is open"
    );
    assert!(managed_meta.terminal_socket_path.is_some());

    // Closing the parent write-end of stdin triggers controlled shutdown.
    drop(managed.child.stdin.take());
    let managed_exit = rt
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Some(status) = managed.child.try_wait().expect("poll managed exit") {
                        return status;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
        })
        .expect("managed daemon did not exit after parent stdin EOF");
    assert!(
        managed_exit.success(),
        "managed daemon must exit cleanly on stdin EOF, got {managed_exit:?}"
    );
    assert!(
        !DaemonRunMetadata::file_path(&managed_data).exists(),
        "managed daemon must remove daemon.json on stdin EOF exit"
    );
}
