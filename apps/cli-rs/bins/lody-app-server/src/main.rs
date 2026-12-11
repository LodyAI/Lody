#![forbid(unsafe_code)]

use clap::Parser;
use lody_app_server::cli::{AppServerCli, AppServerCommand};
use lody_app_server::transport::{
    ListenTarget, start_named_pipe_websocket_server, start_uds_websocket_server,
};
use lody_app_server::{build_default_server_state, run_generate_json_schema, run_generate_ts};
use lody_env::{AppServerEnv, HostEnv};
use lody_ports::IdGeneratorPort;
use lody_runtime::{SystemClock, SystemIdGenerator};
use lody_telemetry::{TelemetryConfig, init_telemetry};
use std::io::{self, BufRead};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

fn default_socket_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("run").join("app-server.sock")
}

fn read_host_secret_from_stdin() -> Result<String, String> {
    let stdin = io::stdin();
    let mut line = String::new();
    let n = stdin
        .lock()
        .read_line(&mut line)
        .map_err(|e| format!("failed to read host_secret from stdin: {e}"))?;
    if n == 0 {
        return Err("stdin closed before host_secret line was provided".to_string());
    }
    let trimmed = line.trim().to_string();
    if trimmed.is_empty() {
        return Err("host_secret read from stdin must not be empty".to_string());
    }
    Ok(trimmed)
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = AppServerCli::parse();

    match cli.command {
        AppServerCommand::GenerateTs { out } => match run_generate_ts(out.as_deref()) {
            Ok(output) => {
                println!("{output}");
                ExitCode::SUCCESS
            }
            Err(err) => {
                eprintln!("{err}");
                ExitCode::FAILURE
            }
        },
        AppServerCommand::GenerateJsonSchema { out } => {
            match run_generate_json_schema(out.as_deref()) {
                Ok(output) => {
                    println!("{output}");
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        AppServerCommand::Serve {
            listen,
            data_dir,
            host_secret_stdin,
            runner_token,
        } => {
            let host_env = match HostEnv::from_process() {
                Ok(env) => env,
                Err(err) => {
                    eprintln!("failed to read host environment: {err}");
                    return ExitCode::FAILURE;
                }
            };
            let app_env = AppServerEnv::from_process();
            let effective_data_dir = data_dir.unwrap_or(host_env.data_dir);

            let telemetry_cfg = TelemetryConfig {
                level: host_env.log_level.clone(),
                trace_enabled: host_env.log_trace,
                log_dir: Some(effective_data_dir.join("logs")),
                stderr_enabled: false,
                trace_events_path: host_env.trace_events_path.clone(),
                ..TelemetryConfig::default()
            };
            let _telemetry_guard = init_telemetry(telemetry_cfg);

            let clock = Arc::new(SystemClock::new());
            let ids = Arc::new(SystemIdGenerator::new());

            let listen_str = listen.or(app_env.listen_endpoint).unwrap_or_else(|| {
                format!(
                    "unix://{}",
                    default_socket_path(&effective_data_dir).display()
                )
            });
            let target = match ListenTarget::parse(&listen_str) {
                Ok(t) => t,
                Err(err) => {
                    eprintln!("invalid listen target: {err}");
                    return ExitCode::FAILURE;
                }
            };

            let host_secret = if host_secret_stdin {
                if matches!(target, ListenTarget::Stdio) {
                    eprintln!("--host-secret-stdin cannot be combined with --listen stdio://");
                    return ExitCode::FAILURE;
                }
                match read_host_secret_from_stdin() {
                    Ok(s) => s,
                    Err(err) => {
                        eprintln!("{err}");
                        return ExitCode::FAILURE;
                    }
                }
            } else if let Some(s) = app_env.host_secret {
                s
            } else {
                // Ephemeral in-memory fallback for standalone invocation without DesktopHost secret.
                ids.next_secret_hex()
            };

            let effective_runner = runner_token.or(app_env.runner_token);
            let state = match build_default_server_state(
                effective_data_dir,
                host_secret,
                effective_runner,
                clock,
                ids,
                Duration::from_secs(10),
            ) {
                Ok(st) => st,
                Err(err) => {
                    eprintln!("failed to initialize app-server state: {err}");
                    return ExitCode::FAILURE;
                }
            };

            match target {
                ListenTarget::Stdio => {
                    if let Err(err) = lody_app_server::transport::serve_stdio(state).await {
                        eprintln!("stdio transport failed: {err}");
                        return ExitCode::FAILURE;
                    }
                    ExitCode::SUCCESS
                }
                ListenTarget::UnixSocket(path) => {
                    let server = match start_uds_websocket_server(&path, state) {
                        Ok(s) => s,
                        Err(err) => {
                            eprintln!("failed to start UDS WebSocket server: {err}");
                            return ExitCode::FAILURE;
                        }
                    };
                    lody_telemetry::tracing::info!(
                        socket = %path.display(),
                        "lody-app-server listening over Unix Domain Socket WebSocket"
                    );
                    if let Err(err) = tokio::signal::ctrl_c().await {
                        lody_telemetry::tracing::warn!(error = %err, "ctrl_c listener failed");
                    }
                    server.shutdown().await;
                    ExitCode::SUCCESS
                }
                ListenTarget::NamedPipe(pipe_name) => {
                    let server = match start_named_pipe_websocket_server(&pipe_name, state) {
                        Ok(s) => s,
                        Err(err) => {
                            eprintln!("failed to start Named Pipe WebSocket server: {err}");
                            return ExitCode::FAILURE;
                        }
                    };
                    lody_telemetry::tracing::info!(
                        pipe = %pipe_name,
                        "lody-app-server listening over Windows Named Pipe WebSocket"
                    );
                    if let Err(err) = tokio::signal::ctrl_c().await {
                        lody_telemetry::tracing::warn!(error = %err, "ctrl_c listener failed");
                    }
                    server.shutdown().await;
                    ExitCode::SUCCESS
                }
            }
        }
    }
}
