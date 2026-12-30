#![forbid(unsafe_code)]
#![recursion_limit = "256"]

mod acp_ipc;
mod attachments_ipc;
mod cloud_diagnostics_ipc;
mod code_collab_ipc;
mod controls_ipc;
pub mod daemon_autostart;
#[cfg(test)]
mod daemon_autostart_tests;
mod daemon_lifecycle;
pub mod data_plane;
mod e2ee_pairing_ipc;
pub mod error_map;
mod history_ipc;
pub mod host;
pub mod ipc;
mod local_workspaces_ipc;
pub use local_workspaces_ipc::default_session_scope;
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
pub mod mcp_skills;
mod named_pipe;
mod pair_cli;
mod plaintext_streams_parity;
mod preview_ipc;
mod project_history_ipc;
mod project_ipc;
mod remote_attach;
mod remote_automation;
pub mod runner;
mod session_call_tool;
pub mod session_cli;
mod session_fork_ipc;
mod session_inbox_ipc;
mod session_title_goal_ipc;
mod socket_paths;
#[cfg(unix)]
pub use socket_paths::resolve_private_short_socket_dir;
mod startup_workspaces;
pub mod terminal;
mod today_assets_ipc;
mod workspace_bundle_cli;
mod workspace_move;
pub use workspace_bundle_cli::{
    WORKSPACE_BUNDLE_PLAINTEXT_WARNING, WorkspaceExportArgs, WorkspaceImportArgs,
    format_import_plan,
};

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
    dispatch_machine_rpc_value, prepare_daemon_host_context, read_daemon_update_status,
};
pub use ipc::{
    DEFAULT_DAEMON_SHUTDOWN_BUDGET, DaemonRunMetadata, DeferredRemoteSyncOutcome,
    DeferredRemoteSyncResolver, LocalDaemonOptions, format_history_json, probe_live_daemon,
    query_live_daemon_machine_id, resolve_local_machine_name, send_unix_http,
    send_unix_http_with_headers, serve_local_daemon,
};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, ClockPort, ErrorCode,
    MachineIdentityRestoreOutcome, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    VerifiedPrincipal, WorkspaceId,
};
pub use machine_rpc_ops::build_remote_provider_check;
pub use mcp_http::{
    MCP_HTTP_MACHINE_ID_HEADER, MCP_HTTP_SESSION_ID_HEADER, MCP_HTTP_WORKDIR_B64_HEADER,
    MCP_HTTP_WORKSPACE_ID_HEADER, McpDispatcher, McpHttpTokenRegistry, McpHttpTokenScope,
    McpRequestContext, encode_mcp_context_headers, find_peer_uid_in_proc_net_tcp,
    ip_to_proc_net_hexes, parse_mcp_context_headers, start_mcp_http_server,
    start_mcp_http_server_with_registry, timing_safe_token_equal,
};
pub use pair_cli::{
    DaemonStart, PairArgs, PairConfirmationView, PairOutcome, PairTerminalPrinter, PairedWorkspace,
    PairingLocationView, list_paired_workspaces, resolve_paired_workspace,
    should_use_pairing_color,
};
pub use project_ipc::{ProjectControlHost, execute_encrypted_project_control};
pub use remote_automation::build_remote_automation_control_hook;
pub use runner::{
    PendingUpgradeOp, ReleaseSpec, RunnerLaunchConfig, RunnerStateRecord, SwitchPolicy,
    UpgradeOutcomeKind, UpgradeOutcomeRecord, clear_stale_waiting_upgrade_outcome,
    compute_file_sha256_hex, execute_managed_upgrade_step, live_runner_pid, load_runner_state,
    queue_pending_upgrade, record_upgrade_wait_outcome, run_daemon_runner_foreground,
    save_runner_state, verify_release_binary,
};
use serde_json::{Value, json};
pub use session_call_tool::{
    SessionCallToolRequest, SessionToolBridgeOutput, execute_session_call_tool,
};
use std::io::Read as _;
use std::path::{Path, PathBuf};
#[cfg(not(windows))]
use std::process::{Command, Stdio};
use std::time::Duration;
pub use terminal::{
    resolve_terminal_socket_path, resolve_terminal_socket_path_with_roots,
    start_local_terminal_server,
};

#[derive(Debug, Parser)]
#[command(name = "lody", disable_version_flag = true)]
struct CliRoot {
    #[arg(short = 'V', short_alias = 'v', long = "version")]
    version: bool,
    #[command(subcommand)]
    command: Option<CliCommand>,
}

#[derive(Debug, Subcommand)]
enum CliCommand {
    Version,
    Status {
        #[arg(long)]
        json: bool,
    },
    Start {
        #[arg(long)]
        debug: bool,
        /// Trigger graceful daemon shutdown when stdin reaches EOF (managed supervisor mode only).
        #[arg(long = "exit-on-stdin-eof")]
        exit_on_stdin_eof: bool,
        #[arg(long, value_name = "CREDENTIAL|-")]
        auth: Option<String>,
        /// Read login credential or API key from stdin instead of argv.
        #[arg(long = "auth-stdin", conflicts_with = "auth")]
        auth_stdin: bool,
        #[arg(long = "machine-name")]
        machine_name: Option<String>,
        /// Serve an encrypted workspace paired with `lody pair --offer` (`account/workspace`).
        #[arg(long = "paired-workspace", value_name = "ACCOUNT/WORKSPACE", conflicts_with_all = ["auth", "auth_stdin"])]
        paired_workspace: Option<String>,
    },
    McpStdio,
    Login {
        #[arg(long)]
        server: Option<String>,
        #[arg(long, value_name = "CREDENTIAL|-")]
        auth: Option<String>,
        /// Read login credential or API key from stdin instead of argv.
        #[arg(long = "auth-stdin", conflicts_with = "auth")]
        auth_stdin: bool,
        #[arg(long = "machine-name")]
        machine_name: Option<String>,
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
    #[command(name = "daemon-runner", hide = true)]
    DaemonRunner,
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
    Workspace {
        #[command(subcommand)]
        action: workspace_bundle_cli::WorkspaceSubcommand,
    },
}

#[derive(Debug, Subcommand)]
enum DaemonSubcommand {
    Start {
        #[arg(long = "skip-auth-check")]
        skip_auth_check: bool,
        #[arg(long, value_name = "CREDENTIAL|-")]
        auth: Option<String>,
        /// Read login credential or API key from stdin instead of argv.
        #[arg(long = "auth-stdin", conflicts_with = "auth")]
        auth_stdin: bool,
        #[arg(long = "machine-name")]
        machine_name: Option<String>,
        /// Serve an encrypted workspace paired with `lody pair --offer` (`account/workspace`).
        #[arg(long = "paired-workspace", value_name = "ACCOUNT/WORKSPACE", conflicts_with_all = ["auth", "auth_stdin"])]
        paired_workspace: Option<String>,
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
    Runner {
        #[arg(long = "paired-workspace", value_name = "ACCOUNT/WORKSPACE")]
        paired_workspace: Option<String>,
    },
    Stop,
    Status {
        #[arg(long)]
        json: bool,
    },
    Autostart {
        #[command(subcommand)]
        action: DaemonAutostartSubcommand,
    },
}

#[derive(Debug, Subcommand)]
enum DaemonAutostartSubcommand {
    Install {
        #[arg(long = "service-path")]
        service_path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    Uninstall {
        #[arg(long = "service-path")]
        service_path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    Status {
        #[arg(long = "service-path")]
        service_path: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaemonAutostartAction {
    Install,
    Uninstall,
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
    List(session_cli::SessionListArgs),
    Create(session_cli::SessionCreateArgs),
    Chat(session_cli::SessionChatArgs),
    Status(session_cli::SessionStatusArgs),
    #[command(visible_alias = "cancel")]
    Stop(session_cli::SessionStopArgs),
    History(session_cli::SessionHistoryArgs),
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

const MAX_AUTH_CREDENTIAL_BYTES: usize = 16_384;

#[derive(Clone, PartialEq, Eq)]
pub enum AuthCredentialSource {
    Inline(String),
    Stdin,
}

impl std::fmt::Debug for AuthCredentialSource {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Inline(_) => formatter.write_str("Inline(\"[REDACTED]\")"),
            Self::Stdin => formatter.write_str("Stdin"),
        }
    }
}

fn parse_auth_credential_source(
    auth: Option<String>,
    auth_stdin: bool,
) -> Option<AuthCredentialSource> {
    if auth_stdin {
        return Some(AuthCredentialSource::Stdin);
    }
    auth.map(|raw| {
        if raw.trim() == "-" {
            AuthCredentialSource::Stdin
        } else {
            AuthCredentialSource::Inline(raw)
        }
    })
}

pub fn resolve_auth_credential_source(source: &AuthCredentialSource) -> PortResult<String> {
    let raw = match source {
        AuthCredentialSource::Inline(credential) => credential.clone(),
        AuthCredentialSource::Stdin => {
            let mut input = String::new();
            std::io::stdin()
                .lock()
                .take((MAX_AUTH_CREDENTIAL_BYTES + 1) as u64)
                .read_to_string(&mut input)
                .map_err(|err| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("Failed to read credential from stdin: {err}"),
                    )
                })?;
            if input.len() > MAX_AUTH_CREDENTIAL_BYTES {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "Credential read from stdin exceeds maximum allowed length",
                ));
            }
            input
        }
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Credential cannot be empty",
        ));
    }
    if trimmed.len() > MAX_AUTH_CREDENTIAL_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Credential exceeds maximum allowed length",
        ));
    }
    Ok(trimmed.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchPlan {
    PrintVersion,
    StartDaemonBackground {
        skip_auth_check: bool,
        auth: Option<AuthCredentialSource>,
        machine_name: Option<String>,
        paired_workspace: Option<String>,
    },
    RunDaemonForeground {
        exit_on_stdin_eof: bool,
        auth: Option<AuthCredentialSource>,
        machine_name: Option<String>,
        paired_workspace: Option<String>,
    },
    RunDaemonRunner {
        resume: bool,
        paired_workspace: Option<String>,
    },
    StopDaemon,
    DaemonAutostart {
        action: DaemonAutostartAction,
        service_path: Option<PathBuf>,
        json: bool,
    },
    Login {
        server: Option<String>,
        auth: Option<AuthCredentialSource>,
        machine_name: Option<String>,
        json: bool,
    },
    Logout {
        json: bool,
    },
    OneShot(OneShotAction),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OneShotAction {
    Help {
        text: String,
    },
    Pair(pair_cli::PairArgs),
    Status,
    StatusJson,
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
    SessionHistory(session_cli::SessionHistoryArgs),
    SessionDiff {
        session_id: String,
        turn_id: String,
        json: bool,
    },
    SessionArchive {
        session_id: String,
        json: bool,
    },
    SessionList(Box<session_cli::SessionListArgs>),
    SessionCreate(Box<session_cli::SessionCreateArgs>),
    SessionChat(Box<session_cli::SessionChatArgs>),
    SessionStatus(session_cli::SessionStatusArgs),
    SessionStop(session_cli::SessionStopArgs),
    WorkspaceExport(workspace_bundle_cli::WorkspaceExportArgs),
    WorkspaceImport(workspace_bundle_cli::WorkspaceImportArgs),
}

pub fn parse_cli_args(args: &[String]) -> PortResult<DispatchPlan> {
    parse_cli_args_with_offer_env(args, || match lody_env::HostEnv::from_process() {
        Ok(env) => env.e2ee_offer_env,
        Err(_) => None,
    })
}

fn parse_cli_args_with_offer_env(
    args: &[String],
    fallback_offer: impl FnOnce() -> Option<String>,
) -> PortResult<DispatchPlan> {
    let mut full = Vec::with_capacity(args.len() + 1);
    full.push("lody".to_string());
    full.extend(args.iter().cloned());

    let parsed = match CliRoot::try_parse_from(&full) {
        Ok(parsed) => parsed,
        Err(err) => {
            if err.kind() == clap::error::ErrorKind::DisplayHelp {
                return Ok(DispatchPlan::OneShot(OneShotAction::Help {
                    text: err.to_string().trim_end_matches('\n').to_string(),
                }));
            }
            if err.kind() == clap::error::ErrorKind::DisplayVersion {
                return Ok(DispatchPlan::PrintVersion);
            }
            let mut command = args
                .iter()
                .map(String::as_str)
                .skip_while(|arg| matches!(*arg, "-v" | "-V" | "--version"));
            let is_pair = match command.next() {
                Some("pair") => true,
                Some("machine") => command.next() == Some("pair"),
                _ => false,
            };
            let has_offer = args
                .iter()
                .any(|arg| matches!(arg.split('=').next(), Some("--offer" | "--e2ee-offer")));
            if is_pair
                && !has_offer
                && err.kind() == clap::error::ErrorKind::MissingRequiredArgument
                && let Some(env_offer) = fallback_offer()
                && !env_offer.trim().is_empty()
            {
                let mut with_offer = full;
                with_offer.push(format!("--offer={env_offer}"));
                CliRoot::try_parse_from(&with_offer).map_err(|_| pair_cli::invalid_offer_input())?
            } else if is_pair || has_offer {
                return Err(pair_cli::invalid_offer_input());
            } else {
                return Err(PortError::from_source(
                    PortErrorKind::InvalidInput,
                    err.to_string(),
                    err,
                ));
            }
        }
    };
    if parsed.version {
        return Ok(DispatchPlan::PrintVersion);
    }

    match parsed.command {
        None => Ok(DispatchPlan::OneShot(OneShotAction::Status)),
        Some(CliCommand::Status { json }) => Ok(DispatchPlan::OneShot(if json {
            OneShotAction::StatusJson
        } else {
            OneShotAction::Status
        })),
        Some(CliCommand::Start {
            exit_on_stdin_eof,
            auth,
            auth_stdin,
            machine_name,
            paired_workspace,
            ..
        }) => Ok(DispatchPlan::RunDaemonForeground {
            exit_on_stdin_eof,
            auth: parse_auth_credential_source(auth, auth_stdin),
            machine_name,
            paired_workspace,
        }),
        Some(CliCommand::Version) => Ok(DispatchPlan::PrintVersion),
        Some(CliCommand::McpStdio) => Ok(DispatchPlan::OneShot(OneShotAction::McpStdio)),
        Some(CliCommand::Login {
            server,
            auth,
            auth_stdin,
            machine_name,
            json,
        }) => Ok(DispatchPlan::Login {
            server,
            auth: parse_auth_credential_source(auth, auth_stdin),
            machine_name,
            json,
        }),
        Some(CliCommand::Logout { json }) => Ok(DispatchPlan::Logout { json }),
        Some(CliCommand::DaemonRunner) => Ok(DispatchPlan::RunDaemonRunner {
            resume: true,
            paired_workspace: None,
        }),
        Some(CliCommand::Daemon { action }) => match action {
            Some(DaemonSubcommand::Start {
                skip_auth_check,
                auth,
                auth_stdin,
                machine_name,
                paired_workspace,
            }) => Ok(DispatchPlan::StartDaemonBackground {
                skip_auth_check,
                auth: parse_auth_credential_source(auth, auth_stdin),
                machine_name,
                paired_workspace,
            }),
            Some(
                DaemonSubcommand::Run { exit_on_stdin_eof }
                | DaemonSubcommand::StartForeground { exit_on_stdin_eof },
            ) => Ok(DispatchPlan::RunDaemonForeground {
                exit_on_stdin_eof,
                auth: None,
                machine_name: None,
                paired_workspace: None,
            }),
            Some(DaemonSubcommand::Runner { paired_workspace }) => {
                Ok(DispatchPlan::RunDaemonRunner {
                    resume: false,
                    paired_workspace,
                })
            }
            Some(DaemonSubcommand::Stop) => Ok(DispatchPlan::StopDaemon),
            Some(DaemonSubcommand::Status { json }) => Ok(DispatchPlan::OneShot(if json {
                OneShotAction::StatusJson
            } else {
                OneShotAction::Status
            })),
            Some(DaemonSubcommand::Autostart { action }) => match action {
                DaemonAutostartSubcommand::Install { service_path, json } => {
                    Ok(DispatchPlan::DaemonAutostart {
                        action: DaemonAutostartAction::Install,
                        service_path,
                        json,
                    })
                }
                DaemonAutostartSubcommand::Uninstall { service_path, json } => {
                    Ok(DispatchPlan::DaemonAutostart {
                        action: DaemonAutostartAction::Uninstall,
                        service_path,
                        json,
                    })
                }
                DaemonAutostartSubcommand::Status { service_path, json } => {
                    Ok(DispatchPlan::DaemonAutostart {
                        action: DaemonAutostartAction::Status,
                        service_path,
                        json,
                    })
                }
            },
            None => Ok(DispatchPlan::OneShot(OneShotAction::Status)),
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
            SessionSubcommand::List(list_args) => {
                session_cli::validate_list_args(&list_args)?;
                Ok(DispatchPlan::OneShot(OneShotAction::SessionList(Box::new(
                    list_args,
                ))))
            }
            SessionSubcommand::Create(create_args) => {
                session_cli::validate_create_args(&create_args)?;
                Ok(DispatchPlan::OneShot(OneShotAction::SessionCreate(
                    Box::new(create_args),
                )))
            }
            SessionSubcommand::Chat(chat_args) => {
                session_cli::validate_chat_args(&chat_args)?;
                Ok(DispatchPlan::OneShot(OneShotAction::SessionChat(Box::new(
                    chat_args,
                ))))
            }
            SessionSubcommand::Status(status_args) => {
                session_cli::validate_status_args(&status_args)?;
                Ok(DispatchPlan::OneShot(OneShotAction::SessionStatus(
                    status_args,
                )))
            }
            SessionSubcommand::Stop(stop_args) => {
                session_cli::validate_stop_args(&stop_args)?;
                Ok(DispatchPlan::OneShot(OneShotAction::SessionStop(stop_args)))
            }
            SessionSubcommand::History(history_args) => {
                session_cli::validate_history_args(&history_args)?;
                Ok(DispatchPlan::OneShot(OneShotAction::SessionHistory(
                    history_args,
                )))
            }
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
        Some(CliCommand::Workspace { action }) => match action {
            workspace_bundle_cli::WorkspaceSubcommand::Export(args) => {
                Ok(DispatchPlan::OneShot(OneShotAction::WorkspaceExport(args)))
            }
            workspace_bundle_cli::WorkspaceSubcommand::Import(args) => {
                Ok(DispatchPlan::OneShot(OneShotAction::WorkspaceImport(args)))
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

pub fn notify_live_daemon_cloud_recheck(data_dir: &Path) -> bool {
    let Some(meta) = probe_live_daemon(data_dir) else {
        return false;
    };
    let Ok(body) = unix_http_status_checked(send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/cloud/recheck",
        meta.token.as_deref(),
        Some(&json!({})),
    )) else {
        return false;
    };
    serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("triggered").and_then(|t| t.as_bool()))
        .unwrap_or(false)
}

pub fn start_daemon_detached(
    data_dir: &Path,
    clock: &dyn ClockPort,
    paired_workspace: Option<&str>,
) -> Result<(), String> {
    let ready = || -> Result<bool, String> {
        let Some(meta) = probe_live_daemon(data_dir) else {
            return Ok(false);
        };
        if let Some(requested) = paired_workspace
            && meta.paired_workspace.as_deref() != Some(requested.trim())
        {
            return Err("the running daemon is not serving this pairing; stop it before changing workspaces".into());
        }
        Ok(true)
    };
    if ready()? {
        return Ok(());
    }
    // Never spawn a second runner while an existing runner holds `runner.lock`.
    if runner::is_runner_lock_held(data_dir) {
        let started = clock.now_monotonic_ms();
        while clock.now_monotonic_ms().elapsed_since(started) < 15_000 {
            if ready()? {
                return Ok(());
            }
            if !runner::is_runner_lock_held(data_dir) {
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        if ready()? {
            return Ok(());
        }
        if runner::is_runner_lock_held(data_dir) {
            return Err("timed out waiting for existing lody daemon runner readiness".to_string());
        }
    }
    let exe = std::env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
    let mut args = vec!["daemon", "runner"];
    if let Some(reference) = paired_workspace {
        args.extend(["--paired-workspace", reference]);
    }
    #[cfg(windows)]
    {
        lody_win_pipe_acl::spawn_detached_nul_stdio(&exe, &args)
            .map_err(|e| format!("spawn daemon runner: {e}"))?;
    }
    #[cfg(not(windows))]
    {
        Command::new(exe)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("spawn daemon runner: {e}"))?;
    }

    let started = clock.now_monotonic_ms();
    while clock.now_monotonic_ms().elapsed_since(started) < 15_000 {
        if ready()? {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    Err("timed out waiting for background lody daemon readiness".to_string())
}

/// Stops the daemon `data_dir` records and any live runner supervising it. A record whose process
/// is gone counts as stopped and is removed. A live daemon or runner that does not stop is an error.
pub fn stop_running_daemon(data_dir: &Path, clock: &dyn ClockPort) -> Result<(), String> {
    let runner_pid = runner::live_runner_pid(data_dir);
    let meta = DaemonRunMetadata::read(data_dir);
    let mut signal_runner_immediately = meta.is_none();
    if let Some(meta) = meta {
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
        let mut child_stopped = false;
        while clock.now_monotonic_ms().elapsed_since(started) < 10_000 {
            if !DaemonRunMetadata::file_path(data_dir).exists()
                && probe_live_daemon(data_dir).is_none()
            {
                child_stopped = true;
                break;
            }
            if daemon_lifecycle::clear_record_of_dead_daemon(&meta, data_dir)? {
                child_stopped = true;
                signal_runner_immediately = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        if !child_stopped {
            return Err("timed out waiting for running lody daemon to stop".to_string());
        }
    }
    if let Some(pid) = runner_pid {
        runner::stop_runner_pid(data_dir, pid, signal_runner_immediately, clock)?;
    }
    Ok(())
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
        Ok((400, body)) => Err(PortError::new(PortErrorKind::InvalidInput, body)),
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
    if code == Some("invalid_request") {
        return PortError::new(PortErrorKind::InvalidInput, message);
    }
    let parsed = code
        .and_then(|raw| serde_json::from_value::<ErrorCode>(Value::String(raw.to_string())).ok());
    match parsed {
        Some(err_code) => PortError::with_code(err_code, message),
        None => PortError::new(PortErrorKind::Internal, message),
    }
}

fn project_control_cli(control: &Path, token: Option<&str>, payload: Value) -> PortResult<String> {
    let (status, body) = send_unix_http(control, "POST", "/project-control", token, Some(&payload))
        .map_err(|e| PortError::from_source(PortErrorKind::Unavailable, e.to_string(), e))?;
    if status == 401 {
        return Err(PortError::new(PortErrorKind::Unauthorized, body));
    }
    if let Ok(reply) = serde_json::from_str::<Value>(&body)
        && reply["ok"] != true
    {
        let message = reply["message"]
            .as_str()
            .unwrap_or("Project request failed");
        return Err(daemon_control_port_err(reply["error"].as_str(), message));
    }
    if !(200..300).contains(&status) {
        return Err(PortError::new(PortErrorKind::Internal, body));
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

fn format_live_status_json(meta: &ipc::DaemonRunMetadata) -> PortResult<String> {
    let health_body = unix_http_status_checked(send_unix_http(
        Path::new(&meta.socket_path),
        "GET",
        "/healthz",
        meta.token.as_deref(),
        None,
    ))?;
    let mut obj = serde_json::from_str::<serde_json::Map<String, Value>>(&health_body)
        .map_err(ipc_json_err)?;
    obj.insert("running".to_string(), Value::Bool(true));
    if let Ok(state_body) = unix_http_status_checked(send_unix_http(
        Path::new(&meta.socket_path),
        "GET",
        "/state",
        meta.token.as_deref(),
        None,
    )) && let Ok(state_val) = serde_json::from_str::<Value>(&state_body)
    {
        for key in [
            "phase",
            "startupStage",
            "userId",
            "mountedWorkspaces",
            "issues",
            "cloud",
        ] {
            if let Some(val) = state_val.get(key) {
                obj.insert(key.to_string(), val.clone());
            }
        }
    }
    serde_json::to_string_pretty(&Value::Object(obj)).map_err(ipc_json_err)
}

fn format_offline_status_json(view: &lody_app::DaemonStatusView) -> PortResult<String> {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct OfflineStatus<'a> {
        ok: bool,
        running: bool,
        machine_id: &'a str,
        connected: bool,
        active_profile_id: &'a lody_app::ProfileId,
        server_origin: &'a Option<String>,
        storage_lease_mode: lody_app::StorageLeaseMode,
        capabilities: &'a lody_app::CapabilitySet,
    }
    serde_json::to_string_pretty(&OfflineStatus {
        ok: true,
        running: false,
        machine_id: &view.machine_id.0,
        connected: view.connected,
        active_profile_id: &view.active_profile_id,
        server_origin: &view.server_origin,
        storage_lease_mode: view.storage_lease_mode,
        capabilities: &view.capabilities,
    })
    .map_err(ipc_json_err)
}

pub fn try_execute_via_live_daemon(
    data_dir: &Path,
    action: &OneShotAction,
) -> Option<PortResult<String>> {
    if let OneShotAction::Help { text } = action {
        return Some(Ok(text.clone()));
    }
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
        OneShotAction::StatusJson => Some(format_live_status_json(&meta)),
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
        OneShotAction::SessionHistory(args) => Some(session_cli::execute_live_history(&meta, args)),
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
        OneShotAction::SessionList(args) => Some(session_cli::execute_live_list(&meta, args)),
        OneShotAction::SessionCreate(args) => Some(session_cli::execute_live_create(&meta, args)),
        OneShotAction::SessionChat(args) => Some(session_cli::execute_live_chat(&meta, args)),
        OneShotAction::SessionStatus(args) => Some(session_cli::execute_live_status(&meta, args)),
        OneShotAction::SessionStop(args) => Some(session_cli::execute_live_stop(&meta, args)),
        OneShotAction::WorkspaceExport(args) => Some(workspace_bundle_cli::execute_live_export(
            data_dir, &meta, args,
        )),
        OneShotAction::WorkspaceImport(args) => Some(workspace_bundle_cli::execute_live_import(
            data_dir, &meta, args,
        )),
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
    execute_offline_oneshot_with_data_dir(service, None, action)
}

pub fn execute_offline_oneshot_with_data_dir(
    service: &dyn ApplicationService,
    data_dir: Option<&Path>,
    action: OneShotAction,
) -> PortResult<String> {
    let account_id = data_dir
        .and_then(ipc::cached_or_credential_user_id)
        .map(lody_app::UserId);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: Some(std::process::id()),
        account_id,
    };
    match action {
        OneShotAction::Help { text } => Ok(text),
        OneShotAction::Pair(args) => args.execute(service),
        OneShotAction::Status | OneShotAction::McpStdio => {
            let resp = service.query(&caller, AppQuery::DaemonStatus)?;
            Ok(format!("{resp:?}"))
        }
        OneShotAction::StatusJson => {
            let resp = service.query(&caller, AppQuery::DaemonStatus)?;
            if let AppResponse::DaemonStatus(view) = resp {
                format_offline_status_json(&view)
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected daemon status response",
                ))
            }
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
        OneShotAction::SessionHistory(args) => {
            session_cli::execute_offline_history(service, &caller, &args)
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
        OneShotAction::SessionList(args) => {
            session_cli::execute_offline_list(service, &caller, &args)
        }
        OneShotAction::SessionStatus(args) => {
            session_cli::execute_offline_status(service, &caller, &args)
        }
        OneShotAction::SessionCreate(_) => Err(session_cli::daemon_required_error("create")),
        OneShotAction::SessionChat(_) => Err(session_cli::daemon_required_error("chat")),
        OneShotAction::SessionStop(_) => Err(session_cli::daemon_required_error("stop")),
        OneShotAction::WorkspaceExport(_) | OneShotAction::WorkspaceImport(_) => {
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "Choose an active workspace with --workspace; start the daemon first",
            ))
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

    #[test]
    fn parse_cli_args_handles_help_version_status_and_session_subcommands() {
        use super::{DispatchPlan, OneShotAction, parse_cli_args, try_execute_via_live_daemon};
        use lody_app::PortErrorKind;
        let to_vec = |slice: &[&str]| slice.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();

        for help_args in [
            &["--help"][..],
            &["-h"][..],
            &["login", "--help"][..],
            &["session", "--help"][..],
            &["session", "create", "--help"][..],
            &["pair", "--offer", "tok-secret", "--help"][..],
        ] {
            let plan = parse_cli_args(&to_vec(help_args)).expect("help should not error");
            let DispatchPlan::OneShot(ref action @ OneShotAction::Help { ref text }) = plan else {
                panic!("expected OneShotAction::Help for {help_args:?}, got {plan:?}");
            };
            assert!(text.contains("Usage:"), "missing Usage in {text}");
            assert!(!text.contains("tok-secret"));
            let out = try_execute_via_live_daemon(std::path::Path::new("/nonexistent"), action)
                .expect("help should execute without daemon or runtime")
                .expect("help should succeed");
            assert_eq!(out, *text);
        }

        for ver_args in [
            &["--version"][..],
            &["-V"][..],
            &["-v"][..],
            &["version"][..],
        ] {
            assert_eq!(
                parse_cli_args(&to_vec(ver_args)).unwrap(),
                DispatchPlan::PrintVersion
            );
        }

        let bad = parse_cli_args(&to_vec(&["--definitely-invalid-flag"])).unwrap_err();
        assert_eq!(bad.kind, PortErrorKind::InvalidInput);

        assert_eq!(
            parse_cli_args(&to_vec(&["status"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::Status)
        );
        assert_eq!(
            parse_cli_args(&to_vec(&["status", "--json"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::StatusJson)
        );
        assert_eq!(
            parse_cli_args(&to_vec(&["daemon", "status", "--json"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::StatusJson)
        );

        assert!(matches!(
            parse_cli_args(&to_vec(&["session", "list", "--json"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::SessionList(_))
        ));
        assert!(matches!(
            parse_cli_args(&to_vec(&["session", "create", "--json", "hello"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::SessionCreate(_))
        ));
        assert!(matches!(
            parse_cli_args(&to_vec(&["session", "chat", "s1", "hello", "--json"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::SessionChat(_))
        ));
        assert!(matches!(
            parse_cli_args(&to_vec(&["session", "status", "s1", "--json"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::SessionStatus(_))
        ));
        assert!(matches!(
            parse_cli_args(&to_vec(&["session", "stop", "s1", "--json"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::SessionStop(_))
        ));
        assert!(matches!(
            parse_cli_args(&to_vec(&["session", "cancel", "s1", "--json"])).unwrap(),
            DispatchPlan::OneShot(OneShotAction::SessionStop(_))
        ));

        let conflicting =
            parse_cli_args(&to_vec(&["session", "list", "--archived", "--all"])).unwrap_err();
        assert_eq!(conflicting.kind, PortErrorKind::InvalidInput);

        let zero_limit = parse_cli_args(&to_vec(&["session", "list", "--limit", "0"])).unwrap_err();
        assert_eq!(zero_limit.kind, PortErrorKind::InvalidInput);

        let missing_prompt = parse_cli_args(&to_vec(&["session", "create"])).unwrap_err();
        assert_eq!(missing_prompt.kind, PortErrorKind::InvalidInput);

        let bad_mcp = parse_cli_args(&to_vec(&[
            "session",
            "create",
            "--mcp-server-ids",
            "not-json",
            "hi",
        ]))
        .unwrap_err();
        assert_eq!(bad_mcp.kind, PortErrorKind::InvalidInput);
    }

    #[test]
    fn parse_cli_args_falls_back_to_host_env_offer_when_flag_omitted() {
        use super::{parse_cli_args, parse_cli_args_with_offer_env};
        use lody_app::PortErrorKind;
        let to_vec = |slice: &[&str]| slice.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();

        let explicit = parse_cli_args(&to_vec(&["pair", "--offer", "env-offer-token"]))
            .expect("explicit pair parses");
        let explicit_json =
            parse_cli_args(&to_vec(&["pair", "--offer", "env-offer-token", "--json"]))
                .expect("explicit pair json parses");

        let plan_pair = parse_cli_args_with_offer_env(&to_vec(&["pair"]), || {
            Some("env-offer-token".to_string())
        })
        .expect("pair with fallback env offer should succeed");
        assert_eq!(plan_pair, explicit);

        let plan_machine_pair =
            parse_cli_args_with_offer_env(&to_vec(&["machine", "pair", "--json"]), || {
                Some("env-offer-token".to_string())
            })
            .expect("machine pair with fallback env offer should succeed");
        assert_eq!(plan_machine_pair, explicit_json);

        let err = parse_cli_args_with_offer_env(&to_vec(&["pair"]), || None)
            .expect_err("missing offer without env fallback must fail");
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
    }
}
