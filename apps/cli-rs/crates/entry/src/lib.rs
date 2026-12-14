#![forbid(unsafe_code)]
#![recursion_limit = "256"]

mod acp_ipc;
mod attachments_ipc;
mod code_collab_ipc;
mod controls_ipc;
mod daemon_lifecycle;
pub mod data_plane;
mod e2ee_pairing_ipc;
pub mod error_map;
mod history_ipc;
pub mod host;
pub mod ipc;
mod machine_agent_config_ipc;
mod machine_monitor_plane;
mod machine_rpc_ipc;
mod machine_rpc_ops;
mod mcp_catalog;
mod mcp_envelope;
mod mcp_extra_tools;
pub mod mcp_http;
mod mcp_session_orchestration;
mod mcp_session_read;
mod named_pipe;
mod pair_cli;
mod preview_ipc;
mod project_ipc;
pub mod runner;
mod session_call_tool;
mod socket_paths;
mod startup_workspaces;
pub mod terminal;

use clap::{Parser, Subcommand};
pub use data_plane::{
    DataPlaneBroadcaster, LOCAL_LORO_DATA_PLANE_MAX_FRAME_BYTES,
    LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION, LocalMachineDataPlaneConfig,
    resolve_data_plane_socket_path, start_local_loro_data_plane_server,
    start_local_loro_data_plane_server_with_broadcaster,
    start_local_loro_data_plane_server_with_machine,
};
pub use host::{
    DaemonHost, DaemonHostConfig, DaemonHostContext, PUBLIC_RUNTIME_ARTIFACTS_URL,
    dispatch_machine_rpc_value, prepare_daemon_host_context,
};
pub use ipc::{
    DEFAULT_DAEMON_SHUTDOWN_BUDGET, DaemonRunMetadata, LocalDaemonOptions, format_history_json,
    probe_live_daemon, query_live_daemon_machine_id, send_unix_http, send_unix_http_with_headers,
    serve_local_daemon, serve_local_daemon_with_data_plane, serve_local_daemon_with_options,
    serve_local_daemon_with_remote_sync,
};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, ClockPort, ErrorCode,
    MachineIdentityRestoreOutcome, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    VerifiedPrincipal, WorkspaceId,
};
pub use mcp_http::{
    MCP_HTTP_MACHINE_ID_HEADER, MCP_HTTP_SESSION_ID_HEADER, MCP_HTTP_WORKDIR_B64_HEADER,
    MCP_HTTP_WORKSPACE_ID_HEADER, McpDispatcher, McpHttpTokenRegistry, McpHttpTokenScope,
    McpRequestContext, encode_mcp_context_headers, find_peer_uid_in_proc_net_tcp,
    ip_to_proc_net_hexes, parse_mcp_context_headers, start_mcp_http_server,
    start_mcp_http_server_with_registry, timing_safe_token_equal,
};
pub use pair_cli::PairArgs;
pub use runner::{
    PendingUpgradeOp, ReleaseSpec, RunnerLaunchConfig, RunnerStateRecord, SwitchPolicy,
    UpgradeOutcomeKind, UpgradeOutcomeRecord, compute_file_sha256_hex,
    execute_managed_upgrade_step, load_runner_state, run_daemon_runner_foreground,
    save_runner_state, verify_release_binary,
};
use serde_json::{Value, json};
pub use session_call_tool::{
    SessionCallToolRequest, SessionToolBridgeOutput, execute_session_call_tool,
};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
pub use terminal::{
    resolve_terminal_socket_path, resolve_terminal_socket_path_with_roots,
    start_local_terminal_server,
};

#[derive(Debug, Parser)]
#[command(name = "lody", disable_version_flag = true)]
struct CliRoot {
    #[arg(short = 'V', long = "version")]
    version: bool,
    #[command(subcommand)]
    command: Option<CliCommand>,
}

#[derive(Debug, Subcommand)]
enum CliCommand {
    Version,
    Status,
    Start {
        #[arg(long)]
        debug: bool,
        /// Trigger graceful daemon shutdown when stdin reaches EOF (managed supervisor mode only).
        #[arg(long = "exit-on-stdin-eof")]
        exit_on_stdin_eof: bool,
    },
    McpStdio,
    Login {
        #[arg(long)]
        server: String,
        #[arg(long)]
        json: bool,
    },
    Logout {
        #[arg(long)]
        json: bool,
    },
    Daemon {
        #[command(subcommand)]
        action: Option<DaemonSubcommand>,
    },
    Machine {
        #[command(subcommand)]
        action: MachineSubcommand,
    },
    Pair(pair_cli::PairArgs),
    Project {
        #[command(subcommand)]
        action: ProjectSubcommand,
    },
    Session {
        #[command(subcommand)]
        action: SessionSubcommand,
    },
}

#[derive(Debug, Subcommand)]
enum DaemonSubcommand {
    Start {
        #[arg(long = "skip-auth-check")]
        skip_auth_check: bool,
    },
    Run {
        #[arg(long = "exit-on-stdin-eof")]
        exit_on_stdin_eof: bool,
    },
    #[command(name = "start-foreground")]
    StartForeground {
        #[arg(long = "exit-on-stdin-eof")]
        exit_on_stdin_eof: bool,
    },
    Runner,
    Stop,
    Status,
}

#[derive(Debug, Subcommand)]
enum MachineSubcommand {
    Pair(pair_cli::PairArgs),
    #[command(name = "restore-id")]
    RestoreId {
        machine_id: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum ProjectSubcommand {
    Add {
        path: PathBuf,
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
        #[arg(long)]
        json: bool,
    },
    List {
        #[arg(long, value_name = "ID")]
        workspace: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Scan {
        path: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum SessionSubcommand {
    History {
        session_id: String,
        #[arg(long)]
        offline: bool,
        #[arg(long)]
        json: bool,
    },
    Diff {
        session_id: String,
        turn_id: String,
        #[arg(long)]
        json: bool,
    },
    Archive {
        session_id: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchPlan {
    PrintVersion,
    StartDaemonBackground,
    RunDaemonForeground { exit_on_stdin_eof: bool },
    RunDaemonRunner,
    StopDaemon,
    Login { server: String, json: bool },
    Logout { json: bool },
    OneShot(OneShotAction),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OneShotAction {
    Pair(pair_cli::PairArgs),
    Status,
    McpStdio,
    MachineRestoreId {
        machine_id: String,
        json: bool,
    },
    ProjectAdd {
        path: PathBuf,
        workspace: Option<WorkspaceId>,
        json: bool,
    },
    ProjectList {
        workspace: Option<WorkspaceId>,
        json: bool,
    },
    ProjectScan {
        path: PathBuf,
        json: bool,
    },
    SessionHistory {
        session_id: String,
        offline: bool,
        json: bool,
    },
    SessionDiff {
        session_id: String,
        turn_id: String,
        json: bool,
    },
    SessionArchive {
        session_id: String,
        json: bool,
    },
}

pub fn parse_cli_args(args: &[String]) -> PortResult<DispatchPlan> {
    let mut full = Vec::with_capacity(args.len() + 1);
    full.push("lody".to_string());
    full.extend(args.iter().cloned());

    let parsed = CliRoot::try_parse_from(full).map_err(|err| {
        let mut command = args
            .iter()
            .map(String::as_str)
            .skip_while(|arg| matches!(*arg, "-V" | "--version"));
        let is_pair = match command.next() {
            Some("pair") => true,
            Some("machine") => command.next() == Some("pair"),
            _ => false,
        };
        let has_offer = args
            .iter()
            .any(|arg| arg == "--offer" || arg.starts_with("--offer="));
        if (is_pair || has_offer) && err.kind() != clap::error::ErrorKind::DisplayHelp {
            return pair_cli::invalid_offer_input();
        }
        PortError::from_source(PortErrorKind::InvalidInput, err.to_string(), err)
    })?;
    if parsed.version {
        return Ok(DispatchPlan::PrintVersion);
    }

    match parsed.command {
        None | Some(CliCommand::Status) => Ok(DispatchPlan::OneShot(OneShotAction::Status)),
        Some(CliCommand::Start {
            exit_on_stdin_eof, ..
        }) => Ok(DispatchPlan::RunDaemonForeground { exit_on_stdin_eof }),
        Some(CliCommand::Version) => Ok(DispatchPlan::PrintVersion),
        Some(CliCommand::McpStdio) => Ok(DispatchPlan::OneShot(OneShotAction::McpStdio)),
        Some(CliCommand::Login { server, json }) => Ok(DispatchPlan::Login { server, json }),
        Some(CliCommand::Logout { json }) => Ok(DispatchPlan::Logout { json }),
        Some(CliCommand::Daemon { action }) => match action {
            Some(DaemonSubcommand::Start { .. }) => Ok(DispatchPlan::StartDaemonBackground),
            Some(
                DaemonSubcommand::Run { exit_on_stdin_eof }
                | DaemonSubcommand::StartForeground { exit_on_stdin_eof },
            ) => Ok(DispatchPlan::RunDaemonForeground { exit_on_stdin_eof }),
            Some(DaemonSubcommand::Runner) => Ok(DispatchPlan::RunDaemonRunner),
            Some(DaemonSubcommand::Stop) => Ok(DispatchPlan::StopDaemon),
            Some(DaemonSubcommand::Status) | None => {
                Ok(DispatchPlan::OneShot(OneShotAction::Status))
            }
        },
        Some(CliCommand::Pair(args)) => Ok(DispatchPlan::OneShot(OneShotAction::Pair(args))),
        Some(CliCommand::Machine { action }) => match action {
            MachineSubcommand::Pair(args) => Ok(DispatchPlan::OneShot(OneShotAction::Pair(args))),
            MachineSubcommand::RestoreId { machine_id, json } => {
                Ok(DispatchPlan::OneShot(OneShotAction::MachineRestoreId {
                    machine_id,
                    json,
                }))
            }
        },
        Some(CliCommand::Project { action }) => match action {
            ProjectSubcommand::Add {
                path,
                workspace,
                json,
            } => Ok(DispatchPlan::OneShot(OneShotAction::ProjectAdd {
                path,
                workspace: workspace.map(WorkspaceId),
                json,
            })),
            ProjectSubcommand::List { workspace, json } => {
                Ok(DispatchPlan::OneShot(OneShotAction::ProjectList {
                    workspace: workspace.map(WorkspaceId),
                    json,
                }))
            }
            ProjectSubcommand::Scan { path, json } => {
                Ok(DispatchPlan::OneShot(OneShotAction::ProjectScan {
                    path,
                    json,
                }))
            }
        },
        Some(CliCommand::Session { action }) => match action {
            SessionSubcommand::History {
                session_id,
                offline,
                json,
            } => Ok(DispatchPlan::OneShot(OneShotAction::SessionHistory {
                session_id,
                offline,
                json,
            })),
            SessionSubcommand::Diff {
                session_id,
                turn_id,
                json,
            } => Ok(DispatchPlan::OneShot(OneShotAction::SessionDiff {
                session_id,
                turn_id,
                json,
            })),
            SessionSubcommand::Archive { session_id, json } => {
                Ok(DispatchPlan::OneShot(OneShotAction::SessionArchive {
                    session_id,
                    json,
                }))
            }
        },
    }
}

pub fn format_restore_machine_id_output(
    outcome: &MachineIdentityRestoreOutcome,
    json_mode: bool,
) -> PortResult<String> {
    if json_mode {
        return serde_json::to_string_pretty(&json!({
            "ok": true,
            "changed": outcome.changed,
            "targetMachineId": outcome.target_machine_id.0,
            "previousMachineId": outcome.previous_machine_id.as_ref().map(|m| &m.0),
            "previousCredentialMachineId": outcome.previous_credential_machine_id.as_ref().map(|m| &m.0),
            "credentialsUpdated": outcome.credentials_updated,
            "anchorUpdated": outcome.anchor_updated,
            "backupDir": outcome.backup_dir,
        }))
        .map_err(|e| PortError::from_source(PortErrorKind::Internal, e.to_string(), e));
    }

    if !outcome.changed {
        return Ok(format!(
            "Local machine ID is already {}. No changes were made.",
            outcome.target_machine_id.0
        ));
    }

    let mut lines = vec![format!(
        "Restored local machine ID to {}",
        outcome.target_machine_id.0
    )];
    if let Some(prev) = &outcome.previous_machine_id
        && prev != &outcome.target_machine_id
    {
        lines.push(format!("  Previous machine-id: {}", prev.0));
    }
    if let Some(prev_cred) = &outcome.previous_credential_machine_id
        && prev_cred != &outcome.target_machine_id
    {
        lines.push(format!("  Previous credentials machineId: {}", prev_cred.0));
    }
    lines.push(format!(
        "  credentials.json updated: {}",
        if outcome.credentials_updated {
            "yes"
        } else {
            "no (not present)"
        }
    ));
    lines.push(format!(
        "  backup anchor updated: {}",
        if outcome.anchor_updated { "yes" } else { "no" }
    ));
    if let Some(dir) = &outcome.backup_dir {
        lines.push(format!("  Backup saved to: {}", dir.display()));
    }
    lines.push(
        "Restart Lody (desktop app or `lody daemon start`) to reconnect with the restored identity."
            .to_string(),
    );
    Ok(lines.join("\n"))
}

pub fn format_restore_machine_id_error(message: &str, json_mode: bool) -> String {
    if json_mode {
        serde_json::to_string_pretty(&json!({
            "ok": false,
            "error": message,
        }))
        .unwrap_or_else(|_| "{\"ok\":false}".to_string())
    } else {
        message.to_string()
    }
}

pub fn start_daemon_detached(data_dir: &Path, clock: &dyn ClockPort) -> Result<(), String> {
    if probe_live_daemon(data_dir).is_some() {
        return Ok(());
    }
    let exe = std::env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
    Command::new(exe)
        .args(["daemon", "run"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("spawn daemon run: {e}"))?;

    let started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(started) < 15_000 {
        if probe_live_daemon(data_dir).is_some() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    Err("timed out waiting for background lody daemon readiness".to_string())
}

pub fn stop_running_daemon(data_dir: &Path, clock: &dyn ClockPort) -> Result<(), String> {
    let Some(meta) = DaemonRunMetadata::read(data_dir) else {
        return Ok(());
    };
    lody_telemetry::ResultObserveExt::log_debug_if_err(
        send_unix_http(
            Path::new(&meta.control_socket_path),
            "POST",
            "/daemon-shutdown",
            meta.token.as_deref(),
            Some(&json!({})),
        ),
        "entry.stop_daemon_request",
    );
    let started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(started) < 10_000 {
        if !DaemonRunMetadata::file_path(data_dir).exists() && probe_live_daemon(data_dir).is_none()
        {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    Err("timed out waiting for running lody daemon to stop".to_string())
}

pub fn run_mcp_stdio_bridge(
    data_dir: &Path,
    socket_override: Option<&Path>,
    ctx: &McpRequestContext,
) -> Result<(), String> {
    use std::io::{BufRead, Write};

    let extra_headers = encode_mcp_context_headers(ctx);
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let mut line = String::new();

    loop {
        line.clear();
        let bytes_read = reader
            .read_line(&mut line)
            .map_err(|e| format!("MCP stdio input failed: {e}"))?;
        if bytes_read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let parsed = match serde_json::from_str::<Value>(trimmed) {
            Ok(v) => v,
            Err(_) => {
                let err_frame = json!({
                    "jsonrpc": "2.0",
                    "error": { "code": -32700, "message": "Parse error" },
                    "id": Value::Null,
                });
                writeln!(writer, "{err_frame}")
                    .and_then(|()| writer.flush())
                    .map_err(|e| format!("MCP stdio output failed: {e}"))?;
                continue;
            }
        };

        let req_id = parsed.get("id").cloned();
        let meta = DaemonRunMetadata::read(data_dir);
        let resolved_socket: Option<PathBuf> = socket_override
            .map(Path::to_path_buf)
            .or_else(|| meta.as_ref().map(|m| PathBuf::from(&m.control_socket_path)));
        let token = meta.as_ref().and_then(|m| m.token.as_deref());

        let Some(sock) = resolved_socket else {
            if let Some(id) = req_id {
                let err_frame = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32000, "message": "Lody daemon control socket unavailable" },
                });
                writeln!(writer, "{err_frame}")
                    .and_then(|()| writer.flush())
                    .map_err(|e| format!("MCP stdio output failed: {e}"))?;
            }
            continue;
        };

        match send_unix_http_with_headers(
            &sock,
            "POST",
            "/mcp-control",
            token,
            &extra_headers,
            Some(&parsed),
        ) {
            Ok((202, _)) => {}
            Ok((200, resp_body)) => {
                let compact = match serde_json::from_str::<Value>(&resp_body) {
                    Ok(v) => serde_json::to_string(&v).unwrap_or(resp_body),
                    Err(_) => resp_body.trim().to_string(),
                };
                if !compact.is_empty() {
                    writeln!(writer, "{compact}")
                        .and_then(|()| writer.flush())
                        .map_err(|e| format!("MCP stdio output failed: {e}"))?;
                }
            }
            Ok((status, resp_body)) => {
                if let Some(id) = req_id {
                    let err_frame = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32000,
                            "message": format!("Lody daemon MCP control HTTP {status}: {}", resp_body.trim()),
                        },
                    });
                    writeln!(writer, "{err_frame}")
                        .and_then(|()| writer.flush())
                        .map_err(|e| format!("MCP stdio output failed: {e}"))?;
                }
            }
            Err(err) => {
                if let Some(id) = req_id {
                    let err_frame = json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32000,
                            "message": format!("Lody daemon MCP control unreachable: {err}"),
                        },
                    });
                    writeln!(writer, "{err_frame}")
                        .and_then(|()| writer.flush())
                        .map_err(|e| format!("MCP stdio output failed: {e}"))?;
                }
            }
        }
    }

    Ok(())
}

fn unix_http_body(res: std::io::Result<(u16, String)>) -> PortResult<String> {
    res.map(|(_, body)| body)
        .map_err(|e| PortError::from_source(PortErrorKind::Unavailable, e.to_string(), e))
}

fn unix_http_status_checked(res: std::io::Result<(u16, String)>) -> PortResult<String> {
    match res {
        Ok((status, body)) if (200..300).contains(&status) => Ok(body),
        Ok((401, body)) => Err(PortError::new(PortErrorKind::Unauthorized, body)),
        Ok((_, body)) => Err(PortError::new(PortErrorKind::Internal, body)),
        Err(e) => Err(PortError::from_source(
            PortErrorKind::Unavailable,
            e.to_string(),
            e,
        )),
    }
}

fn ipc_json_err(err: serde_json::Error) -> PortError {
    PortError::from_source(PortErrorKind::Internal, err.to_string(), err)
}

fn daemon_control_port_err(code: Option<&str>, message: &str) -> PortError {
    let parsed = code
        .and_then(|raw| serde_json::from_value::<ErrorCode>(Value::String(raw.to_string())).ok());
    match parsed {
        Some(err_code) => PortError::with_code(err_code, message),
        None => PortError::new(PortErrorKind::Internal, message),
    }
}

fn project_control_cli(control: &Path, token: Option<&str>, payload: Value) -> PortResult<String> {
    let body = unix_http_status_checked(send_unix_http(
        control,
        "POST",
        "/project-control",
        token,
        Some(&payload),
    ))?;
    let reply: Value = serde_json::from_str(&body).map_err(ipc_json_err)?;
    if reply["ok"] != true {
        let message = reply["message"]
            .as_str()
            .unwrap_or("Project request failed");
        return Err(daemon_control_port_err(reply["error"].as_str(), message));
    }
    Ok(body)
}

// Preserve the storage-only CLI's flat array while retaining the owner when a
// path (and therefore project ID) is registered in more than one workspace.
fn format_offline_project_catalog(
    workspaces: &[lody_app::WorkspaceProjects],
) -> PortResult<String> {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ProjectRow<'a> {
        workspace_id: &'a WorkspaceId,
        #[serde(flatten)]
        project: &'a lody_app::LocalProjectRecord,
    }
    #[derive(serde::Serialize)]
    struct ProjectList<'a> {
        kind: &'static str,
        projects: Vec<ProjectRow<'a>>,
    }
    let mut projects = Vec::new();
    for group in workspaces {
        projects.extend(group.projects.iter().map(|project| ProjectRow {
            workspace_id: &group.workspace_id,
            project,
        }));
    }
    serde_json::to_string(&ProjectList {
        kind: "projects_listed",
        projects,
    })
    .map_err(ipc_json_err)
}

pub(crate) fn resolve_project_workspace(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    requested: Option<WorkspaceId>,
) -> PortResult<(WorkspaceId, String)> {
    match service.query(caller, AppQuery::ResolveProjectWorkspace { requested })? {
        AppResponse::ProjectWorkspaceResolved { workspace_id, name } => Ok((workspace_id, name)),
        _ => Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected project workspace response",
        )),
    }
}

pub fn try_execute_via_live_daemon(
    data_dir: &Path,
    action: &OneShotAction,
) -> Option<PortResult<String>> {
    if matches!(
        action,
        OneShotAction::MachineRestoreId { .. } | OneShotAction::Pair(_)
    ) {
        return None;
    }

    let meta = probe_live_daemon(data_dir)?;
    let control = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    match action {
        OneShotAction::Status => {
            let res = send_unix_http(Path::new(&meta.socket_path), "GET", "/healthz", tok, None);
            Some(unix_http_status_checked(res))
        }
        OneShotAction::ProjectAdd {
            path, workspace, ..
        } => Some(project_control_cli(
            control,
            tok,
            json!({
                "type": "local-project/add",
                "rootPath": path,
                "workspaceId": workspace,
            }),
        )),
        OneShotAction::ProjectList { workspace, .. } => Some(project_control_cli(
            control,
            tok,
            json!({
                "type": "local-project/list",
                "workspaceId": workspace,
            }),
        )),
        OneShotAction::ProjectScan { path, .. } => {
            let machine_id =
                query_live_daemon_machine_id(&meta).unwrap_or_else(|| "local".to_string());
            let res = send_unix_http(
                control,
                "POST",
                "/project-control",
                tok,
                Some(&json!({
                    "type": "local-project/scan",
                    "machineId": machine_id,
                    "rootPath": path,
                })),
            );
            Some(unix_http_body(res))
        }
        OneShotAction::SessionHistory { session_id, .. } => {
            let res = send_unix_http(
                control,
                "POST",
                "/session-control",
                tok,
                Some(&json!({
                    "type": "session/history",
                    "sessionId": session_id,
                })),
            );
            Some(unix_http_body(res).and_then(|body| extract_first_ndjson_response(&body)))
        }
        OneShotAction::SessionDiff {
            session_id,
            turn_id,
            ..
        } => {
            let res = send_unix_http(
                control,
                "POST",
                "/session-control",
                tok,
                Some(&json!({
                    "type": "session/turn_diff",
                    "sessionId": session_id,
                    "turnId": turn_id,
                })),
            );
            Some(unix_http_body(res).and_then(|body| extract_first_ndjson_response(&body)))
        }
        OneShotAction::SessionArchive { session_id, .. } => {
            let res = send_unix_http(
                control,
                "POST",
                "/session-control",
                tok,
                Some(&json!({
                    "type": "session/archive",
                    "sessionId": session_id,
                })),
            );
            Some(unix_http_body(res).and_then(|body| extract_first_ndjson_response(&body)))
        }
        _ => None,
    }
}

fn extract_first_ndjson_response(body: &str) -> PortResult<String> {
    if let Ok(envelope) = serde_json::from_str::<Value>(body) {
        if envelope.get("ok").and_then(Value::as_bool) == Some(false) {
            let err = envelope
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("ipc error");
            let code = envelope.get("code").and_then(Value::as_str);
            return Err(daemon_control_port_err(code, err));
        }
        if let Some(first) = envelope
            .get("responses")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
        {
            return serde_json::to_string(first).map_err(ipc_json_err);
        }
    }
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let frame: Value = serde_json::from_str(trimmed).map_err(ipc_json_err)?;
        match frame.get("kind").and_then(Value::as_str) {
            Some("response") => {
                if let Some(resp) = frame.get("response") {
                    return serde_json::to_string(resp).map_err(ipc_json_err);
                }
            }
            Some("error") => {
                let err = frame
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("ipc error");
                let code = frame.get("code").and_then(Value::as_str);
                return Err(daemon_control_port_err(code, err));
            }
            _ => {}
        }
    }
    Err(PortError::new(
        PortErrorKind::Unavailable,
        "missing response frame from daemon",
    ))
}

pub fn execute_offline_oneshot(
    service: &dyn ApplicationService,
    action: OneShotAction,
) -> PortResult<String> {
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(std::process::id()),
        account_id: None,
    };
    match action {
        OneShotAction::Pair(args) => args.execute(service),
        OneShotAction::Status | OneShotAction::McpStdio => {
            let resp = service.query(&caller, AppQuery::DaemonStatus)?;
            Ok(format!("{resp:?}"))
        }
        OneShotAction::MachineRestoreId { machine_id, json } => {
            let resp = service.execute(
                &caller,
                AppCommand::RestoreMachineId {
                    target_machine_id: machine_id,
                    active_host_pid: None,
                },
            )?;
            if let AppResponse::MachineIdRestored(outcome) = resp {
                format_restore_machine_id_output(&outcome, json)
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                ))
            }
        }
        OneShotAction::ProjectAdd {
            path, workspace, ..
        } => {
            let (workspace_id, _) = resolve_project_workspace(service, &caller, workspace)?;
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "project".to_string());
            let resp = service.execute(
                &caller,
                AppCommand::RegisterWorkspaceProject {
                    workspace_id: workspace_id.clone(),
                    name,
                    root_path: path,
                },
            )?;
            if let AppResponse::ProjectRegistered(rec) = resp {
                serde_json::to_string(&json!({
                    "ok": true,
                    "type": "local-project/add",
                    "result": {
                        "localProjectId": rec.project_id.0,
                        "name": rec.name,
                        "rootPath": rec.root_path,
                        "workspaceIds": [workspace_id.0],
                    }
                }))
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response",
                ))
            }
        }
        OneShotAction::ProjectList {
            workspace: Some(workspace_id),
            ..
        } => {
            let resp = service.query(&caller, AppQuery::ListWorkspaceProjects { workspace_id })?;
            serde_json::to_string(&resp).map_err(ipc_json_err)
        }
        OneShotAction::ProjectList {
            workspace: None, ..
        } => {
            let AppResponse::ProjectCatalogListed { workspaces } =
                service.query(&caller, AppQuery::ListProjectCatalog { requested: None })?
            else {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected project catalog response",
                ));
            };
            format_offline_project_catalog(&workspaces)
        }
        OneShotAction::ProjectScan { path, .. } => {
            let resp = service.query(&caller, AppQuery::ScanProjectFiles { root_path: path })?;
            serde_json::to_string(&resp)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
        OneShotAction::SessionHistory { session_id, .. } => {
            let resp = service.query(
                &caller,
                AppQuery::GetSessionHistory {
                    workspace_id: WorkspaceId("*".to_string()),
                    session_id: SessionId(session_id.clone()),
                },
            )?;
            if let AppResponse::SessionHistory { turns } = resp {
                let val = format_history_json(&session_id, &turns);
                serde_json::to_string(&val)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected history response",
                ))
            }
        }
        OneShotAction::SessionDiff {
            session_id,
            turn_id,
            ..
        } => {
            let resp = service.query(
                &caller,
                AppQuery::GetTurnDiff {
                    workspace_id: WorkspaceId("*".to_string()),
                    session_id: SessionId(session_id),
                    turn_id: TurnId(turn_id),
                },
            )?;
            serde_json::to_string(&resp)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
        OneShotAction::SessionArchive { session_id, .. } => {
            drop(service.execute(
                &caller,
                AppCommand::ArchiveSession {
                    workspace_id: WorkspaceId("*".to_string()),
                    session_id: SessionId(session_id.clone()),
                },
            )?);
            serde_json::to_string(&json!({
                "ok": true,
                "sessionId": session_id,
            }))
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
        }
    }
}

#[cfg(test)]
mod child_env_blocklist_tests {
    /// lody-env cannot depend on ports, so the agent-launch list and the terminal list are two
    /// constants; a key missing from either leaks a host credential into a child process.
    #[test]
    fn env_and_ports_child_credential_blocklists_match() {
        let mut from_env = lody_env::CHILD_CREDENTIAL_AND_BOOTSTRAP_BLOCKLIST.to_vec();
        let mut from_ports = lody_ports::CHILD_CREDENTIAL_ENV_BLOCKLIST.to_vec();
        from_env.sort_unstable();
        from_ports.sort_unstable();
        assert_eq!(from_env, from_ports);
    }
}
