use lody_entry::{
    DaemonRunMetadata, daemon_autostart::inspect_current_host_linux_linger, probe_live_daemon,
    send_unix_http,
};
use lody_env::AppServerEnv;
use lody_ports::ClockPort;
use lody_telemetry::{
    redact_log_text,
    serde_json::{self, Map, Value, json},
};
use std::fs::File;
#[cfg(unix)]
use std::io::Write;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;
use std::process::ExitCode;
#[cfg(unix)]
use std::time::Duration;
use std::time::UNIX_EPOCH;

#[cfg(unix)]
const PROTOCOL_VERSION: u64 = 1;
#[cfg(unix)]
const WIRE_HEADER_LEN: usize = 18;
#[cfg(unix)]
const WIRE_KIND_RPC_JSON: u8 = 1;
#[cfg(unix)]
const WIRE_KIND_PING: u8 = 7;
#[cfg(unix)]
const WIRE_KIND_PONG: u8 = 8;
#[cfg(unix)]
const WIRE_KIND_CLOSE: u8 = 9;
#[cfg(unix)]
const WIRE_FLAG_FIN: u8 = 0x01;
#[cfg(unix)]
const WIRE_FLAG_CONTINUATION: u8 = 0x02;
#[cfg(unix)]
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_LOG_TAIL_READ_BYTES: usize = 512 * 1024;
const MAX_RECENT_LOG_EXCERPTS: usize = 10;
const SEVEN_DAYS_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// Extracts a global `--log-level <LEVEL>` or `--log-level=<LEVEL>` flag before dispatch.
pub fn extract_global_log_level(args: &[String]) -> Result<(Option<String>, Vec<String>), String> {
    let mut level: Option<String> = None;
    let mut rest = Vec::with_capacity(args.len());
    let mut idx = 0usize;
    let mut passthrough = false;
    while idx < args.len() {
        let arg = &args[idx];
        if passthrough {
            rest.push(arg.clone());
            idx += 1;
            continue;
        }
        if arg == "--" {
            passthrough = true;
            rest.push(arg.clone());
            idx += 1;
            continue;
        }
        if arg == "--log-level" {
            let Some(val) = args.get(idx + 1) else {
                return Err("missing value after --log-level".to_string());
            };
            let trimmed = val.trim();
            if trimmed.is_empty() {
                return Err("--log-level requires a non-empty value".to_string());
            }
            level = Some(trimmed.to_string());
            idx += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--log-level=") {
            let trimmed = val.trim();
            if trimmed.is_empty() {
                return Err("--log-level requires a non-empty value".to_string());
            }
            level = Some(trimmed.to_string());
            idx += 1;
            continue;
        }
        rest.push(arg.clone());
        idx += 1;
    }
    Ok((level, rest))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DoctorAction {
    RunDaemon { json: bool },
    Help,
}

/// Parses `lody doctor --daemon [--json]` if the leading subcommand is `doctor`.
pub fn parse_doctor_args(args: &[String]) -> Option<Result<DoctorAction, String>> {
    if args.first().map(String::as_str) != Some("doctor") {
        return None;
    }
    let mut daemon = false;
    let mut json = false;
    for arg in &args[1..] {
        match arg.as_str() {
            "--daemon" => daemon = true,
            "--json" => json = true,
            "--help" | "-h" => return Some(Ok(DoctorAction::Help)),
            other => {
                return Some(Err(format!(
                    "unknown option '{other}' for `lody doctor` (usage: lody doctor --daemon [--json])"
                )));
            }
        }
    }
    if !daemon {
        return Some(Err(
            "`lody doctor` requires `--daemon` (usage: lody doctor --daemon [--json])".to_string(),
        ));
    }
    Some(Ok(DoctorAction::RunDaemon { json }))
}

pub fn print_doctor_help() {
    println!("Usage: lody doctor --daemon [--json] [--log-level <level>]");
    println!();
    println!("Inspect local Lody daemon health, active connections, JSONL logs, and sync-logs.");
}

pub fn run_doctor_daemon(
    effective_data_dir: &Path,
    clock: &dyn ClockPort,
    json_output: bool,
) -> ExitCode {
    let app_env = AppServerEnv::from_process();
    let report = collect_doctor_report(effective_data_dir, &app_env, clock);
    if json_output {
        match serde_json::to_string_pretty(&report) {
            Ok(rendered) => println!("{rendered}"),
            Err(err) => {
                eprintln!("failed to serialize doctor report: {err}");
                return ExitCode::FAILURE;
            }
        }
    } else {
        print_human_report(&report);
    }
    ExitCode::SUCCESS
}

fn collect_doctor_report(data_dir: &Path, app_env: &AppServerEnv, clock: &dyn ClockPort) -> Value {
    let now_ms = clock.now_epoch_ms().as_i64();
    let app_server_json_path = {
        let legacy = data_dir.join("app-server.json");
        let run_scoped = data_dir.join("run").join("app-server.json");
        if legacy.exists() || !run_scoped.exists() {
            legacy
        } else {
            run_scoped
        }
    };
    let app_server_meta = read_json_file(&app_server_json_path);
    let daemon_meta_path = DaemonRunMetadata::file_path(data_dir);
    let daemon_meta_live = probe_live_daemon(data_dir);
    let daemon_meta_raw = read_json_file(&daemon_meta_path);
    let daemon_meta_disk = DaemonRunMetadata::read(data_dir);

    let meta_pid = app_server_meta
        .as_ref()
        .and_then(|v| v.get("pid").and_then(Value::as_u64))
        .and_then(|p| u32::try_from(p).ok());
    let daemon_pid = daemon_meta_live.as_ref().map(|m| m.pid).or_else(|| {
        daemon_meta_raw
            .as_ref()
            .and_then(|v| v.get("pid").and_then(Value::as_u64))
            .and_then(|p| u32::try_from(p).ok())
    });
    let app_server_pid_alive = meta_pid.map(is_pid_alive);

    let configured_app_server_endpoint = app_env
        .listen_endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            app_server_meta
                .as_ref()
                .and_then(|v| v.get("endpoint").and_then(Value::as_str))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        });
    let configured_endpoint = configured_app_server_endpoint
        .clone()
        .or_else(|| daemon_meta_live.as_ref().map(|m| m.socket_path.clone()))
        .or_else(|| daemon_meta_disk.as_ref().map(|m| m.socket_path.clone()));

    let probe = if let Some(ep) = configured_app_server_endpoint.as_deref() {
        probe_and_fetch_snapshot(ep, app_env)
    } else if let Some(meta) = daemon_meta_live.as_ref().or(daemon_meta_disk.as_ref()) {
        probe_local_daemon_http_endpoint(meta)
    } else {
        EndpointProbe {
            reachable: false,
            transport: "none".to_string(),
            error: Some("no app-server endpoint found in env or app-server.json".to_string()),
            snapshot: None,
            snapshot_status: "offline".to_string(),
            snapshot_hint: None,
        }
    };

    let locks = inspect_lockfiles(
        data_dir,
        configured_endpoint.as_deref(),
        probe.reachable,
        app_server_pid_alive,
        daemon_meta_live.is_some(),
    );
    let stale_locks: Vec<String> = locks
        .iter()
        .filter(|entry| entry.get("stale").and_then(Value::as_bool) == Some(true))
        .filter_map(|entry| {
            entry
                .get("path")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .collect();

    let logs = inspect_daemon_logs(&data_dir.join("logs"));
    let sync_logs = inspect_sync_logs(&data_dir.join("sync-logs"), now_ms);
    let systemd_linger = inspect_current_host_linux_linger(data_dir)
        .map(|(status, warning)| json!({ "status": status, "warning": warning }));

    let online = probe.reachable || daemon_meta_live.is_some();
    let status = if online { "online" } else { "offline" };
    let workspaces = summarize_workspaces(data_dir, probe.snapshot.as_ref(), online, &logs);
    let e2ee = summarize_e2ee(data_dir, probe.snapshot.as_ref());
    let cloud = probe
        .snapshot
        .as_ref()
        .and_then(|s| s.pointer("/state/cloud"))
        .cloned();

    json!({
        "status": status,
        "checkedAtMs": now_ms,
        "dataDir": data_dir.display().to_string(),
        "process": {
            "appServerMetadataPath": app_server_json_path.display().to_string(),
            "appServerMetadataExists": app_server_json_path.exists(),
            "appServerPid": meta_pid,
            "appServerPidAlive": app_server_pid_alive,
            "daemonMetadataPath": daemon_meta_path.display().to_string(),
            "daemonLive": daemon_meta_live.is_some(),
            "daemonPid": daemon_pid,
        },
        "endpoint": {
            "configured": configured_endpoint,
            "transport": probe.transport,
            "reachable": probe.reachable,
            "error": probe.error.map(|e| redact_log_text(&e)),
        },
        "locks": locks,
        "staleLocks": stale_locks,
        "snapshotStatus": probe.snapshot_status,
        "snapshotHint": probe.snapshot_hint,
        "snapshot": probe.snapshot,
        "workspaces": workspaces,
        "cloud": cloud,
        "e2ee": e2ee,
        "systemdLinger": systemd_linger,
        "logs": logs,
        "syncLogs": sync_logs,
    })
}

fn summarize_e2ee(data_dir: &Path, snapshot: Option<&Value>) -> Value {
    if let Some(e2ee) = snapshot.and_then(|s| s.pointer("/state/e2ee"))
        && e2ee.is_object()
    {
        return e2ee.clone();
    }
    let mut pending_wipes = Vec::new();
    let e2ee_dir = data_dir.join("e2ee");
    if let Ok(accounts) = std::fs::read_dir(&e2ee_dir) {
        for acc in accounts.flatten() {
            let acc_path = acc.path();
            if !acc_path.is_dir() {
                continue;
            }
            if let Ok(wss) = std::fs::read_dir(&acc_path) {
                for ws in wss.flatten() {
                    if ws.path().join("pending_wipe.json").is_file()
                        && let Some(name) = ws.file_name().to_str()
                    {
                        pending_wipes.push(name.to_string());
                    }
                }
            }
        }
    }
    pending_wipes.sort();
    json!({
        "enabled": false,
        "workspaces": [],
        "downgradeConflicts": [],
        "pendingWipes": pending_wipes,
    })
}

fn summarize_workspaces(
    data_dir: &Path,
    snapshot: Option<&Value>,
    online: bool,
    logs: &Value,
) -> Value {
    let mounted_count = snapshot
        .and_then(|snapshot| snapshot.pointer("/state/mountedWorkspaces"))
        .and_then(Value::as_array)
        .map(Vec::len);
    let cloud_configured = data_dir.join("credentials.json").is_file();
    let catalog_count = match std::fs::read(data_dir.join("workspace-catalog.json")) {
        Ok(raw) => serde_json::from_slice::<Value>(&raw)
            .ok()
            .and_then(|catalog| catalog["workspaces"].as_array().map(Vec::len)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(0),
        Err(_) => None,
    };

    let mut warnings = Vec::new();
    if online && cloud_configured {
        match mounted_count {
            Some(0) => warnings.push(json!({
                "code": "no_workspaces_mounted",
                "message": "The daemon is online with no workspaces mounted. The cloud catalog may have filtered workspaces, or the first sync may still be pending.",
            })),
            None => warnings.push(json!({
                "code": "workspace_mount_count_unavailable",
                "message": "The daemon is online, but the state snapshot does not report how many workspaces are mounted.",
            })),
            Some(_) => {}
        }
    }

    if let Some(cloud) = snapshot.and_then(|s| s.pointer("/state/cloud")) {
        let reachable = cloud
            .get("backendReachable")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if let Some(ws_list) = cloud.get("workspaces").and_then(Value::as_array) {
            for ws in ws_list {
                let ws_id = ws.get("workspaceId").and_then(Value::as_str).unwrap_or("-");
                match ws.get("state").and_then(Value::as_str) {
                    Some("not_registered") => {
                        let detail = ws
                            .get("lastError")
                            .and_then(Value::as_str)
                            .unwrap_or("machine_not_registered");
                        warnings.push(json!({
                            "code": "machine_not_registered",
                            "workspaceId": ws_id,
                            "message": format!("Workspace {ws_id}: machine is NOT registered (not online): {detail}"),
                        }));
                    }
                    Some("network_unreachable") => {
                        let detail = ws
                            .get("lastError")
                            .and_then(Value::as_str)
                            .unwrap_or("network_unreachable");
                        warnings.push(json!({
                            "code": "backend_network_unreachable",
                            "workspaceId": ws_id,
                            "message": format!("Workspace {ws_id}: backend/network unreachable: {detail}"),
                        }));
                    }
                    Some("auth_rejected") => {
                        let detail = ws
                            .get("lastError")
                            .and_then(Value::as_str)
                            .unwrap_or("cloud_auth_rejected");
                        warnings.push(json!({
                            "code": "cloud_auth_rejected",
                            "workspaceId": ws_id,
                            "message": format!("Workspace {ws_id}: authorization rejected or forbidden: {detail}"),
                        }));
                    }
                    Some("registered") => {
                        let ws_online = ws.get("online").and_then(Value::as_bool).unwrap_or(false);
                        if !ws_online {
                            let code = ws
                                .get("errorCode")
                                .and_then(Value::as_str)
                                .unwrap_or("presence_publish_pending");
                            let detail =
                                ws.get("lastError").and_then(Value::as_str).unwrap_or(code);
                            warnings.push(json!({
                                "code": code,
                                "workspaceId": ws_id,
                                "message": format!("Workspace {ws_id}: machine is registered, but cloud presence is NOT online: {detail}"),
                            }));
                        }
                    }
                    _ => {}
                }
            }
        }
        if !reachable && let Some(cat_err) = cloud.get("catalogError").and_then(Value::as_str) {
            warnings.push(json!({
                "code": "backend_network_unreachable",
                "message": format!("Backend unreachable: {cat_err}"),
            }));
        }
    }

    let recent_errors = logs["recentErrors"].as_array().into_iter().flatten();
    for (log_message, code, message) in [
        (
            "skipping workspace that is not safe for plaintext cloud mount",
            "workspace_mount_skipped",
            "Recent daemon logs report a workspace skipped by the plaintext mount safety check.",
        ),
        (
            "workspace remote sync degraded",
            "workspace_sync_degraded",
            "Recent daemon logs report degraded remote sync for a workspace.",
        ),
    ] {
        if recent_errors
            .clone()
            .any(|entry| entry["message"] == log_message)
        {
            warnings.push(json!({"code": code, "message": message}));
        }
    }

    json!({
        "mountedCount": mounted_count,
        "catalogCount": catalog_count,
        "cloudConfigured": cloud_configured,
        "warnings": warnings,
    })
}

struct EndpointProbe {
    reachable: bool,
    transport: String,
    error: Option<String>,
    snapshot: Option<Value>,
    snapshot_status: String,
    snapshot_hint: Option<String>,
}

fn probe_local_daemon_http_endpoint(meta: &DaemonRunMetadata) -> EndpointProbe {
    let sock = Path::new(&meta.socket_path);
    let token = meta.token.as_deref();
    let transport = if looks_like_windows_pipe(&meta.socket_path) {
        "named_pipe".to_string()
    } else {
        "uds".to_string()
    };
    let health = send_unix_http(sock, "GET", "/healthz", token, None);
    let state = send_unix_http(sock, "GET", "/state", token, None);
    match (health, state) {
        (Ok((200, h_body)), Ok((200, s_body))) => {
            let healthz = serde_json::from_str::<Value>(&h_body).unwrap_or(Value::String(h_body));
            let state_val = serde_json::from_str::<Value>(&s_body).unwrap_or(Value::String(s_body));
            EndpointProbe {
                reachable: true,
                transport,
                error: None,
                snapshot: Some(json!({
                    "healthz": healthz,
                    "state": state_val,
                })),
                snapshot_status: "ok".to_string(),
                snapshot_hint: None,
            }
        }
        (Ok((401, body)), _) | (_, Ok((401, body))) => EndpointProbe {
            reachable: true,
            transport,
            error: Some(redact_log_text(&body)),
            snapshot: None,
            snapshot_status: "unauthorized".to_string(),
            snapshot_hint: Some("local daemon rejected IPC token from run/daemon.json".to_string()),
        },
        (Err(err), _) | (_, Err(err)) => EndpointProbe {
            reachable: false,
            transport,
            error: Some(format!("connect failed: {err}")),
            snapshot: None,
            snapshot_status: "offline".to_string(),
            snapshot_hint: None,
        },
        (Ok((200, _)), Ok((status, body))) | (Ok((status, body)), Ok(_)) => EndpointProbe {
            reachable: true,
            transport,
            error: Some(format!("HTTP {status}: {}", redact_log_text(&body))),
            snapshot: None,
            snapshot_status: "http_error".to_string(),
            snapshot_hint: None,
        },
    }
}

#[cfg_attr(not(unix), allow(unused_variables))]
fn probe_and_fetch_snapshot(endpoint: &str, app_env: &AppServerEnv) -> EndpointProbe {
    #[cfg(unix)]
    {
        if looks_like_windows_pipe(endpoint) {
            return EndpointProbe {
                reachable: false,
                transport: "named_pipe".to_string(),
                error: Some("Windows named pipe endpoint cannot be probed on Unix".to_string()),
                snapshot: None,
                snapshot_status: "unsupported_transport".to_string(),
                snapshot_hint: None,
            };
        }
        probe_uds_endpoint(endpoint, app_env)
    }
    #[cfg(not(unix))]
    {
        EndpointProbe {
            reachable: false,
            transport: if looks_like_windows_pipe(endpoint) {
                "named_pipe".to_string()
            } else {
                "uds".to_string()
            },
            error: Some(
                "live daemon socket inspection is not implemented on this OS target".to_string(),
            ),
            snapshot: None,
            snapshot_status: "unsupported_platform".to_string(),
            snapshot_hint: None,
        }
    }
}

fn looks_like_windows_pipe(endpoint: &str) -> bool {
    endpoint.starts_with(r"\\.\pipe\")
        || endpoint.starts_with("//./pipe/")
        || endpoint.starts_with("pipe://")
}

#[cfg(unix)]
fn probe_uds_endpoint(endpoint: &str, app_env: &AppServerEnv) -> EndpointProbe {
    use std::os::unix::net::UnixStream;

    let path = Path::new(endpoint);
    if !path.exists() {
        return EndpointProbe {
            reachable: false,
            transport: "uds".to_string(),
            error: Some(format!("socket path does not exist: {endpoint}")),
            snapshot: None,
            snapshot_status: "offline".to_string(),
            snapshot_hint: None,
        };
    }

    let initial_stream = match UnixStream::connect(path) {
        Ok(s) => s,
        Err(err) => {
            return EndpointProbe {
                reachable: false,
                transport: "uds".to_string(),
                error: Some(format!("connect failed: {err}")),
                snapshot: None,
                snapshot_status: "offline".to_string(),
                snapshot_hint: None,
            };
        }
    };
    drop(initial_stream.set_read_timeout(Some(Duration::from_secs(2))));
    drop(initial_stream.set_write_timeout(Some(Duration::from_secs(2))));

    let mut attempts: Vec<(&str, &str, Vec<&str>)> = Vec::new();
    if let Some(tok) = app_env
        .runner_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        attempts.push(("agent_runner", tok, vec!["raw-pipe-v1"]));
    }
    if let Some(secret) = app_env
        .host_secret
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        attempts.push((
            "desktop_host",
            secret,
            vec!["raw-pipe-v1", "doctor-readonly"],
        ));
    }

    if attempts.is_empty() {
        let mut s = initial_stream;
        send_close_frame(&mut s);
        return EndpointProbe {
            reachable: true,
            transport: "uds".to_string(),
            error: None,
            snapshot: None,
            snapshot_status: "skipped_missing_token".to_string(),
            snapshot_hint: Some(
                "endpoint reachable; set LODY_APP_SERVER_RUNNER_TOKEN or LODY_APP_SERVER_HOST_SECRET to query daemon/debug-snapshot"
                    .to_string(),
            ),
        };
    }

    let mut first_stream = Some(initial_stream);
    let mut last_err: Option<String> = None;
    for (role, token, caps) in attempts {
        let stream = match first_stream.take() {
            Some(s) => Ok(s),
            None => UnixStream::connect(path).map_err(|err| format!("reconnect failed: {err}")),
        };
        let mut stream = match stream {
            Ok(s) => {
                drop(s.set_read_timeout(Some(Duration::from_secs(2))));
                drop(s.set_write_timeout(Some(Duration::from_secs(2))));
                s
            }
            Err(err) => {
                last_err = Some(err);
                continue;
            }
        };
        match query_snapshot_over_stream(&mut stream, role, token, &caps) {
            Ok(snapshot) => {
                send_close_frame(&mut stream);
                return EndpointProbe {
                    reachable: true,
                    transport: "uds".to_string(),
                    error: None,
                    snapshot: Some(snapshot),
                    snapshot_status: "ok".to_string(),
                    snapshot_hint: None,
                };
            }
            Err(err) => {
                send_close_frame(&mut stream);
                last_err = Some(err);
            }
        }
    }

    EndpointProbe {
        reachable: true,
        transport: "uds".to_string(),
        error: None,
        snapshot: None,
        snapshot_status: "rpc_failed".to_string(),
        snapshot_hint: last_err.map(|e| redact_log_text(&e)),
    }
}

#[cfg(unix)]
fn query_snapshot_over_stream<S: Read + Write>(
    stream: &mut S,
    role: &str,
    token: &str,
    capabilities: &[&str],
) -> Result<Value, String> {
    let mut seq_id = 1u32;
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "role": role,
            "token": token,
            "clientInstanceId": format!("lody-doctor-{}", std::process::id()),
            "capabilities": capabilities,
        }
    });
    send_rpc_json_frame(stream, &mut seq_id, &init_req)?;
    let init_resp = read_rpc_response_for_id(stream, &Value::from(1))?;
    if let Some(err) = init_resp.get("error") {
        return Err(format!("initialize rejected: {err}"));
    }

    let initialized_note = json!({
        "jsonrpc": "2.0",
        "method": "initialized",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "role": role,
            "clientInstanceId": format!("lody-doctor-{}", std::process::id()),
        }
    });
    send_rpc_json_frame(stream, &mut seq_id, &initialized_note)?;

    let snap_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "daemon/debug-snapshot",
        "params": {}
    });
    send_rpc_json_frame(stream, &mut seq_id, &snap_req)?;
    let snap_resp = read_rpc_response_for_id(stream, &Value::from(2))?;
    if let Some(err) = snap_resp.get("error") {
        return Err(format!("daemon/debug-snapshot failed: {err}"));
    }
    snap_resp
        .get("result")
        .cloned()
        .ok_or_else(|| "daemon/debug-snapshot response missing result".to_string())
}

#[cfg(unix)]
fn send_rpc_json_frame<W: Write>(
    stream: &mut W,
    seq_id: &mut u32,
    body: &Value,
) -> Result<(), String> {
    let payload = serde_json::to_vec(body).map_err(|e| format!("encode rpc json: {e}"))?;
    let frame = encode_wire_frame(WIRE_KIND_RPC_JSON, WIRE_FLAG_FIN, *seq_id, 0, &payload)?;
    *seq_id = seq_id.saturating_add(1);
    stream
        .write_all(&frame)
        .map_err(|e| format!("write frame failed: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("flush frame failed: {e}"))
}

#[cfg(unix)]
fn send_close_frame<W: Write>(stream: &mut W) {
    if let Ok(frame) = encode_wire_frame(WIRE_KIND_CLOSE, WIRE_FLAG_FIN, 0, 0, &[]) {
        drop(stream.write_all(&frame));
        drop(stream.flush());
    }
}

#[cfg(unix)]
fn encode_wire_frame(
    kind: u8,
    flags: u8,
    seq_id: u32,
    ack_id: u32,
    payload: &[u8],
) -> Result<Vec<u8>, String> {
    let payload_len = u32::try_from(payload.len())
        .map_err(|_| "wire payload exceeds u32 frame limit".to_string())?;
    let mut out = Vec::with_capacity(WIRE_HEADER_LEN + payload.len());
    out.push(kind);
    out.push(flags);
    out.extend_from_slice(&seq_id.to_be_bytes());
    out.extend_from_slice(&ack_id.to_be_bytes());
    out.extend_from_slice(&0u16.to_be_bytes());
    out.extend_from_slice(&0u16.to_be_bytes());
    out.extend_from_slice(&payload_len.to_be_bytes());
    out.extend_from_slice(payload);
    Ok(out)
}

#[cfg(unix)]
fn read_rpc_response_for_id<S: Read + Write>(
    stream: &mut S,
    target_id: &Value,
) -> Result<Value, String> {
    let mut reassembling: Option<Vec<u8>> = None;
    for _ in 0..256 {
        let mut hdr = [0u8; WIRE_HEADER_LEN];
        stream
            .read_exact(&mut hdr)
            .map_err(|e| format!("read frame header failed: {e}"))?;
        let kind = hdr[0];
        let flags = hdr[1];
        let header_len = u16::from_be_bytes([hdr[12], hdr[13]]) as usize;
        let payload_len = u32::from_be_bytes([hdr[14], hdr[15], hdr[16], hdr[17]]) as usize;
        if header_len + payload_len > MAX_FRAME_BYTES {
            return Err("received oversized wire frame from daemon".to_string());
        }
        if header_len > 0 {
            let mut header_buf = vec![0u8; header_len];
            stream
                .read_exact(&mut header_buf)
                .map_err(|e| format!("read frame metadata failed: {e}"))?;
        }
        let mut payload = vec![0u8; payload_len];
        if payload_len > 0 {
            stream
                .read_exact(&mut payload)
                .map_err(|e| format!("read frame payload failed: {e}"))?;
        }
        if kind == WIRE_KIND_PING {
            if let Ok(pong) = encode_wire_frame(WIRE_KIND_PONG, WIRE_FLAG_FIN, 0, 0, &[]) {
                drop(stream.write_all(&pong));
                drop(stream.flush());
            }
            continue;
        }
        if kind == WIRE_KIND_CLOSE {
            return Err("daemon closed connection before replying".to_string());
        }
        if kind != WIRE_KIND_RPC_JSON {
            continue;
        }
        let full_payload = if (flags & WIRE_FLAG_CONTINUATION) != 0 {
            match reassembling.as_mut() {
                Some(buf) => {
                    buf.extend_from_slice(&payload);
                    if (flags & WIRE_FLAG_FIN) != 0 {
                        reassembling.take().unwrap_or_default()
                    } else {
                        continue;
                    }
                }
                None => return Err("unexpected continuation RPC frame".to_string()),
            }
        } else if (flags & WIRE_FLAG_FIN) == 0 {
            reassembling = Some(payload);
            continue;
        } else {
            payload
        };

        let val: Value = serde_json::from_slice(&full_payload)
            .map_err(|e| format!("decode JSON-RPC payload failed: {e}"))?;
        if val.get("id") == Some(target_id) {
            return Ok(val);
        }
    }
    Err("timed out waiting for matching JSON-RPC response".to_string())
}

fn inspect_lockfiles(
    data_dir: &Path,
    configured_endpoint: Option<&str>,
    endpoint_reachable: bool,
    app_server_pid_alive: Option<bool>,
    daemon_live: bool,
) -> Vec<Value> {
    let mut candidates: Vec<(String, PathBuf, bool)> = vec![
        (
            "app_server".to_string(),
            data_dir.join("app-server.lock"),
            endpoint_reachable || app_server_pid_alive == Some(true),
        ),
        (
            "daemon".to_string(),
            data_dir.join("run").join("daemon.lock"),
            daemon_live,
        ),
        (
            "online_host".to_string(),
            data_dir.join("locks").join("online-host.lock"),
            daemon_live,
        ),
        (
            "storage".to_string(),
            data_dir.join("locks").join("storage.lock"),
            daemon_live || endpoint_reachable,
        ),
    ];
    if let Some(ep) = configured_endpoint
        && !looks_like_windows_pipe(ep)
    {
        let sock_lock = PathBuf::from(format!("{ep}.lock"));
        if !candidates.iter().any(|(_, p, _)| *p == sock_lock) {
            candidates.push((
                "socket".to_string(),
                sock_lock,
                endpoint_reachable || app_server_pid_alive == Some(true),
            ));
        }
    }

    candidates
        .into_iter()
        .map(|(kind, path, owner_live)| {
            let exists = path.exists();
            let meta = if exists {
                std::fs::metadata(&path).ok()
            } else {
                None
            };
            let size_bytes = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ms = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .and_then(|d| i64::try_from(d.as_millis()).ok());
            let stale = exists && !owner_live;
            json!({
                "kind": kind,
                "path": path.display().to_string(),
                "exists": exists,
                "stale": stale,
                "sizeBytes": size_bytes,
                "modifiedMs": modified_ms,
            })
        })
        .collect()
}

fn inspect_daemon_logs(log_dir: &Path) -> Value {
    let mut files: Vec<(String, PathBuf, u64, Option<i64>, bool)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(log_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let is_jsonl = name.starts_with("daemon-")
                && (name.ends_with(".jsonl") || name.contains(".jsonl."));
            let is_text =
                name.starts_with("daemon-") && (name.ends_with(".log") || name.contains(".log."));
            if !is_jsonl && !is_text {
                continue;
            }
            let path = entry.path();
            let meta = std::fs::metadata(&path).ok();
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ms = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .and_then(|d| i64::try_from(d.as_millis()).ok());
            files.push((name, path, size, modified_ms, is_jsonl));
        }
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));

    let latest_jsonl = files
        .iter()
        .find(|(name, _, _, _, is_jsonl)| *is_jsonl && name.ends_with(".jsonl"))
        .map(|(_, path, _, _, _)| path.clone());
    let latest_any = files.first().map(|(_, path, _, _, _)| path.clone());
    let latest_path = latest_jsonl.clone().or(latest_any);

    let recent_errors = latest_jsonl
        .as_deref()
        .map(extract_recent_jsonl_errors)
        .unwrap_or_default();

    let file_values: Vec<Value> = files
        .into_iter()
        .take(20)
        .map(|(name, path, size, modified_ms, is_jsonl)| {
            json!({
                "name": name,
                "path": path.display().to_string(),
                "format": if is_jsonl { "jsonl" } else { "text" },
                "sizeBytes": size,
                "modifiedMs": modified_ms,
            })
        })
        .collect();

    json!({
        "logDir": log_dir.display().to_string(),
        "exists": log_dir.exists(),
        "latestPath": latest_path.map(|p| p.display().to_string()),
        "fileCount": file_values.len(),
        "files": file_values,
        "recentErrors": recent_errors,
    })
}

fn extract_recent_jsonl_errors(path: &Path) -> Vec<Value> {
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len == 0 {
        return Vec::new();
    }
    let start_offset = len.saturating_sub(MAX_LOG_TAIL_READ_BYTES as u64);
    if start_offset > 0 && file.seek(SeekFrom::Start(start_offset)).is_err() {
        return Vec::new();
    }
    let mut raw_bytes = Vec::new();
    if file.read_to_end(&mut raw_bytes).is_err() {
        return Vec::new();
    }
    let tail_bytes = if start_offset > 0 {
        let Some(newline_pos) = raw_bytes.iter().position(|&b| b == b'\n') else {
            return Vec::new();
        };
        &raw_bytes[newline_pos + 1..]
    } else {
        raw_bytes.as_slice()
    };
    let raw = String::from_utf8_lossy(tail_bytes);

    let mut excerpts = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(parsed) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let level = parsed
            .get("level")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase();
        if level != "ERROR" && level != "WARN" {
            continue;
        }
        let mut obj = Map::new();
        if let Some(ts) = parsed.get("ts_ms").and_then(Value::as_i64) {
            obj.insert("tsMs".to_string(), Value::from(ts));
        }
        obj.insert("level".to_string(), Value::String(level));
        if let Some(target) = parsed.get("target").and_then(Value::as_str) {
            obj.insert("target".to_string(), Value::String(redact_log_text(target)));
        }
        let sources = std::iter::once(&parsed).chain(parsed.get("fields"));
        for (output_key, keys) in [
            ("message", &["message"][..]),
            ("method", &["method", "op"][..]),
            ("errorClass", &["error_class", "errorClass"][..]),
            ("errorCode", &["error_code", "errorCode"][..]),
            ("workspaceId", &["workspace_id", "workspaceId"][..]),
            ("turnId", &["turn_id", "turnId"][..]),
        ] {
            let value = sources.clone().find_map(|source| {
                keys.iter()
                    .filter_map(|key| source.get(key))
                    .find_map(|value| match value {
                        Value::String(text) => Some(Value::String(redact_log_text(text))),
                        Value::Number(_) if output_key == "errorCode" => Some(value.clone()),
                        _ => None,
                    })
            });
            if let Some(value) = value {
                obj.insert(output_key.to_string(), value);
            }
        }
        excerpts.push(Value::Object(obj));
    }

    if excerpts.len() > MAX_RECENT_LOG_EXCERPTS {
        let start = excerpts.len() - MAX_RECENT_LOG_EXCERPTS;
        excerpts.drain(0..start);
    }
    excerpts
}

fn inspect_sync_logs(sync_log_dir: &Path, now_ms: i64) -> Value {
    let mut files: Vec<(String, PathBuf, u64, Option<i64>)> = Vec::new();
    collect_sync_log_files_recursive(sync_log_dir, sync_log_dir, &mut files);
    files.sort_by(|a, b| b.3.cmp(&a.3).then_with(|| a.0.cmp(&b.0)));

    let cutoff_ms = now_ms.saturating_sub(SEVEN_DAYS_MS);
    let total_bytes: u64 = files.iter().map(|(_, _, sz, _)| *sz).sum();
    let recent_7d_count = files
        .iter()
        .filter(|(_, _, _, m)| m.is_some_and(|ts| ts >= cutoff_ms))
        .count();
    let non_empty_count = files.iter().filter(|(_, _, sz, _)| *sz > 0).count();
    let persisting = !files.is_empty() && non_empty_count > 0;

    let file_entries: Vec<Value> = files
        .iter()
        .take(50)
        .map(|(rel, _, sz, modified_ms)| {
            json!({
                "name": rel,
                "sizeBytes": sz,
                "modifiedMs": modified_ms,
            })
        })
        .collect();

    json!({
        "syncLogDir": sync_log_dir.display().to_string(),
        "exists": sync_log_dir.exists(),
        "fileCount": files.len(),
        "recent7dFileCount": recent_7d_count,
        "totalBytes": total_bytes,
        "persisting": persisting,
        "files": file_entries,
    })
}

fn collect_sync_log_files_recursive(
    base: &Path,
    dir: &Path,
    out: &mut Vec<(String, PathBuf, u64, Option<i64>)>,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_sync_log_files_recursive(base, &path, out);
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !(name.ends_with(".jsonl") || name.ends_with(".jsonl.zst")) {
            continue;
        }
        let meta = std::fs::metadata(&path).ok();
        let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let modified_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .and_then(|d| i64::try_from(d.as_millis()).ok());
        let rel = path
            .strip_prefix(base)
            .map(|p| p.display().to_string())
            .unwrap_or(name);
        out.push((rel, path, size, modified_ms));
    }
}

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(windows)]
    {
        lody_win_pipe_acl::is_process_alive(pid)
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        drop(pid);
        false
    }
}

fn format_human_process_line(proc_info: &Value) -> String {
    let app_pid = proc_info
        .get("appServerPid")
        .and_then(Value::as_u64)
        .map(|p| p.to_string())
        .unwrap_or_else(|| "-".to_string());
    let daemon_pid = proc_info
        .get("daemonPid")
        .and_then(Value::as_u64)
        .map(|p| p.to_string())
        .unwrap_or_else(|| "-".to_string());
    let daemon_live = proc_info
        .get("daemonLive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    format!("Process: daemonPid={daemon_pid}, appServerPid={app_pid}, daemonLive={daemon_live}")
}

fn print_human_report(report: &Value) {
    let status = report
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let data_dir = report
        .get("dataDir")
        .and_then(Value::as_str)
        .unwrap_or("<unknown>");
    println!("Lody Daemon Doctor: {}", status.to_ascii_uppercase());
    println!("Data dir: {data_dir}");

    if let Some(ep) = report.get("endpoint") {
        let configured = ep
            .get("configured")
            .and_then(Value::as_str)
            .unwrap_or("<none>");
        let reachable = ep
            .get("reachable")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let transport = ep.get("transport").and_then(Value::as_str).unwrap_or("-");
        println!("Endpoint: {configured} (transport={transport}, reachable={reachable})");
        if let Some(err) = ep.get("error").and_then(Value::as_str) {
            println!("  probe error: {err}");
        }
    }

    if let Some(proc_info) = report.get("process") {
        println!("{}", format_human_process_line(proc_info));
    }

    if let Some(linger) = report.get("systemdLinger").filter(|v| !v.is_null()) {
        if let Some(st) = linger.get("status").and_then(Value::as_str) {
            println!("Systemd user linger: {st}");
        }
        if let Some(warning) = linger.get("warning").and_then(Value::as_str) {
            println!("  WARNING: {warning}");
        }
    }

    if let Some(locks) = report.get("locks").and_then(Value::as_array) {
        let present: Vec<&Value> = locks
            .iter()
            .filter(|l| l.get("exists").and_then(Value::as_bool) == Some(true))
            .collect();
        if present.is_empty() {
            println!("Lockfiles: none present");
        } else {
            println!("Lockfiles:");
            for lock in present {
                let kind = lock.get("kind").and_then(Value::as_str).unwrap_or("-");
                let path = lock.get("path").and_then(Value::as_str).unwrap_or("-");
                let stale = lock.get("stale").and_then(Value::as_bool).unwrap_or(false);
                println!("  - [{kind}] {path} (stale={stale})");
            }
        }
    }

    if let Some(hint) = report.get("snapshotHint").and_then(Value::as_str) {
        let st = report
            .get("snapshotStatus")
            .and_then(Value::as_str)
            .unwrap_or("-");
        println!("Live snapshot ({st}): {hint}");
    }

    if let Some(snap) = report.get("snapshot").filter(|v| !v.is_null()) {
        let version = snap.get("version").and_then(Value::as_str).unwrap_or("-");
        let pid = snap.get("pid").and_then(Value::as_u64).unwrap_or(0);
        let uptime_ms = snap.get("uptimeMs").and_then(Value::as_u64).unwrap_or(0);
        let epoch = snap
            .get("activeHostEpoch")
            .and_then(Value::as_u64)
            .map(|e| e.to_string())
            .unwrap_or_else(|| "none".to_string());
        let agent_enabled = snap
            .get("agentSubsystemEnabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let turns = snap
            .get("activeAgentTurns")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        println!(
            "Runtime: version={version}, pid={pid}, uptimeMs={uptime_ms}, activeHostEpoch={epoch}, agentSubsystemEnabled={agent_enabled}, activeAgentTurns={turns}"
        );
        if let Some(cloud) = report.get("cloud").filter(|v| !v.is_null()) {
            let conn_state = cloud
                .get("connectionState")
                .and_then(Value::as_str)
                .unwrap_or("-");
            let reachable = cloud
                .get("backendReachable")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let ws_count = cloud
                .get("workspaces")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            println!(
                "Cloud: state={conn_state}, backendReachable={reachable}, workspaces={ws_count}"
            );
            if let Some(ws_list) = cloud.get("workspaces").and_then(Value::as_array) {
                for ws in ws_list {
                    let ws_id = ws.get("workspaceId").and_then(Value::as_str).unwrap_or("-");
                    let ws_state = ws.get("state").and_then(Value::as_str).unwrap_or("-");
                    let ws_online = ws.get("online").and_then(Value::as_bool).unwrap_or(false);
                    if ws_state != "registered" || !ws_online {
                        let code = ws.get("errorCode").and_then(Value::as_str).unwrap_or("-");
                        println!("  - {ws_id}: state={ws_state} online={ws_online} code={code}");
                    }
                    if ws.get("duplicateMachine").and_then(Value::as_bool) == Some(true) {
                        println!(
                            "  - {ws_id}: another computer is running Lody with this machine's ID; quit Lody on one of them"
                        );
                    }
                }
            }
        }
        if let Some(e2ee) = report.get("e2ee") {
            let enabled = e2ee
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let ws_count = e2ee
                .get("workspaces")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let conflicts = e2ee
                .get("downgradeConflicts")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let pending_wipes = e2ee
                .get("pendingWipes")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            println!(
                "E2EE: enabled={enabled}, workspaces={ws_count}, downgradeConflicts={conflicts}, pendingWipes={pending_wipes}"
            );
        }
        if let Some(conns) = snap.get("activeConnections").and_then(Value::as_array) {
            println!("Active connections ({}):", conns.len());
            for conn in conns {
                let id = conn.get("connId").and_then(Value::as_str).unwrap_or("-");
                let role = conn.get("role").and_then(Value::as_str).unwrap_or("-");
                let queued = conn
                    .get("outboundQueuedBytes")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let ack = conn.get("lastAckSeq").and_then(Value::as_u64).unwrap_or(0);
                println!("  - {id} role={role} outboundQueuedBytes={queued} lastAckSeq={ack}");
            }
        }
        if let Some(events) = snap.get("recentEvents").and_then(Value::as_array)
            && !events.is_empty()
        {
            println!("Recent daemon diagnostic events ({}):", events.len());
            for ev in events.iter().rev().take(5) {
                let comp = ev.get("component").and_then(Value::as_str).unwrap_or("-");
                let name = ev.get("event").and_then(Value::as_str).unwrap_or("-");
                let summary = ev.get("summary").and_then(Value::as_str).unwrap_or("-");
                println!("  - [{comp}] {name}: {summary}");
            }
        }
    }

    if let Some(logs) = report.get("logs") {
        let log_dir = logs.get("logDir").and_then(Value::as_str).unwrap_or("-");
        let latest = logs
            .get("latestPath")
            .and_then(Value::as_str)
            .unwrap_or("<none>");
        let count = logs.get("fileCount").and_then(Value::as_u64).unwrap_or(0);
        println!("Daemon logs ({log_dir}): files={count}, latest={latest}");
        if let Some(errors) = logs.get("recentErrors").and_then(Value::as_array)
            && !errors.is_empty()
        {
            println!("Recent log WARN/ERROR excerpts ({}):", errors.len());
            for err in errors {
                let lvl = err.get("level").and_then(Value::as_str).unwrap_or("-");
                let msg = err.get("message").and_then(Value::as_str).unwrap_or("-");
                println!("  - [{lvl}] {msg}");
            }
        }
    }

    if let Some(sync) = report.get("syncLogs") {
        let dir = sync
            .get("syncLogDir")
            .and_then(Value::as_str)
            .unwrap_or("-");
        let count = sync.get("fileCount").and_then(Value::as_u64).unwrap_or(0);
        let total_bytes = sync.get("totalBytes").and_then(Value::as_u64).unwrap_or(0);
        let persisting = sync
            .get("persisting")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        println!(
            "Sync logs ({dir}): files={count}, totalBytes={total_bytes}, persisting={persisting}"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "lody-doctor-test-{label}-{}-{seq}",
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

    #[test]
    fn extract_global_log_level_handles_both_forms() {
        let args = vec![
            "--log-level".to_string(),
            "debug".to_string(),
            "doctor".to_string(),
            "--daemon".to_string(),
            "--json".to_string(),
        ];
        let (lvl, rest) = extract_global_log_level(&args).expect("parse");
        assert_eq!(lvl.as_deref(), Some("debug"));
        assert_eq!(rest, vec!["doctor", "--daemon", "--json"]);

        let args_eq = vec![
            "doctor".to_string(),
            "--log-level=warn".to_string(),
            "--daemon".to_string(),
        ];
        let (lvl2, rest2) = extract_global_log_level(&args_eq).expect("parse eq");
        assert_eq!(lvl2.as_deref(), Some("warn"));
        assert_eq!(rest2, vec!["doctor", "--daemon"]);
    }

    #[test]
    fn parse_doctor_args_validates_daemon_and_json_flags() {
        let missing = vec!["doctor".to_string()];
        assert!(parse_doctor_args(&missing).expect("some").is_err());

        let valid = vec![
            "doctor".to_string(),
            "--daemon".to_string(),
            "--json".to_string(),
        ];
        assert_eq!(
            parse_doctor_args(&valid),
            Some(Ok(DoctorAction::RunDaemon { json: true }))
        );
        assert!(parse_doctor_args(&["status".to_string()]).is_none());
        drop(TempDirGuard::new("unit-smoke"));
    }

    #[test]
    fn human_process_line_displays_both_daemon_and_app_server_pids() {
        let proc_info = json!({
            "appServerPid": 12345,
            "daemonPid": 67890,
            "daemonLive": true,
        });
        let line = format_human_process_line(&proc_info);
        assert!(line.contains("daemonPid=67890"), "{line}");
        assert!(line.contains("appServerPid=12345"), "{line}");
        assert!(line.contains("daemonLive=true"), "{line}");
        assert!(!is_pid_alive(0));
    }
}
