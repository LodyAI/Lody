use clap::{Parser, Subcommand};
use std::path::PathBuf;

/// CLI arguments for `lody-app-server`.
#[derive(Debug, Parser)]
#[command(
    name = "lody-app-server",
    version = crate::APP_SERVER_VERSION,
    about = "Lody desktop app-server transport and role-isolation"
)]
pub struct AppServerCli {
    /// Log verbosity filter (overrides LODY_LOG / RUST_LOG / LODY_LOG_LEVEL, e.g. info, debug, trace).
    #[arg(long, global = true, value_name = "LEVEL")]
    pub log_level: Option<String>,
    #[command(subcommand)]
    pub command: AppServerCommand,
}

#[derive(Debug, Subcommand)]
pub enum AppServerCommand {
    /// Run the app-server transport listener (`unix://...`, `pipe://...`, or `stdio://`).
    Serve {
        /// Transport endpoint (`unix:///path.sock`, `pipe://...`, or `stdio://`).
        #[arg(long)]
        listen: Option<String>,
        /// Optional data directory override for profile-scoped runtime state.
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// Read `host_secret` from the first line of stdin (never stored in daemon.json).
        #[arg(long)]
        host_secret_stdin: bool,
        /// Defer enabling the embedded agent subsystem until DesktopHost explicitly calls
        /// `agentSubsystem/enable` (Electron-managed mode; keeps standalone startup unchanged).
        #[arg(long)]
        defer_agent_subsystem: bool,
        /// Optional initial `runner_token` for headless AgentRunner connections.
        #[arg(long)]
        runner_token: Option<String>,
    },
}
