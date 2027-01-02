#![forbid(unsafe_code)]

use clap::Parser;
use lody_app_protocol::APP_PROTOCOL_VERSION;
use lody_app_server::cli::{AppServerCli, AppServerCommand};
use lody_app_server::transport::{
    AppServerEndpointMetadata, ListenTarget, RunningAppServer, start_named_pipe_server,
    start_uds_server,
};
use lody_app_server::{APP_SERVER_VERSION, AppServerAssemblyConfig, build_assembled_server_state};
use lody_entry::host_lease::{HostEndpoint, HostLease, HostMode, HostRecord};
use lody_env::{AppServerEnv, HostEnv};
use lody_ports::{ClockPort, IdGeneratorPort, PortError, PortErrorKind};
use lody_runtime::lock::DataDirLock;
use lody_runtime::{SystemClock, SystemIdGenerator};
use lody_telemetry::{TelemetryConfig, append_daily_jsonl_sync, init_telemetry};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead};
#[cfg(unix)]
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

#[cfg(unix)]
fn default_socket_path(
    data_dir: &std::path::Path,
    home_dir: Option<&std::path::Path>,
) -> io::Result<PathBuf> {
    let candidate = data_dir.join("run").join("app-server.sock");
    if candidate.as_os_str().as_encoded_bytes().len()
        < lody_app_server::transport::max_sun_path_bytes()
    {
        return Ok(candidate);
    }
    let runtime_dir = lody_env::xdg_runtime_dir();
    let temp_dir = std::env::temp_dir();
    let short_dir = lody_entry::resolve_private_short_socket_dir(
        data_dir,
        "app.sock",
        runtime_dir.as_deref(),
        Some(temp_dir.as_path()),
        home_dir,
    )?;
    Ok(short_dir.join("app.sock"))
}

#[cfg_attr(unix, allow(dead_code))]
fn default_windows_pipe_endpoint(data_dir: &std::path::Path) -> String {
    let digest = hex::encode(Sha256::digest(data_dir.as_os_str().as_encoded_bytes()));
    format!(r"pipe://\\.\pipe\lody-app-server-{}", &digest[..16])
}

fn default_listen_endpoint(
    data_dir: &std::path::Path,
    #[cfg_attr(not(unix), allow(unused_variables))] home_dir: Option<&std::path::Path>,
) -> io::Result<String> {
    #[cfg(unix)]
    {
        Ok(format!(
            "unix://{}",
            default_socket_path(data_dir, home_dir)?.display()
        ))
    }
    #[cfg(not(unix))]
    {
        Ok(default_windows_pipe_endpoint(data_dir))
    }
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

async fn wait_for_termination_signal() {
    #[cfg(unix)]
    {
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            ctrl = tokio::signal::ctrl_c() => {
                if let Err(err) = ctrl {
                    lody_telemetry::tracing::warn!(error = %err, "ctrl_c listener failed");
                }
            }
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        if let Err(err) = tokio::signal::ctrl_c().await {
            lody_telemetry::tracing::warn!(error = %err, "ctrl_c listener failed");
        }
    }
}

fn configured_drain_timeout(state: &lody_app_server::router::AppServerState) -> Duration {
    Duration::from_millis(
        state
            .shutdown
            .shutdown_params()
            .and_then(|p| p.drain_timeout_ms)
            .unwrap_or(3_000),
    )
}

async fn shutdown_agent_subsystem_with_timeout(state: &lody_app_server::router::AppServerState) {
    let drain_timeout = configured_drain_timeout(state);
    if tokio::time::timeout(drain_timeout, state.agent_subsystem.shutdown())
        .await
        .is_err()
    {
        lody_telemetry::tracing::warn!(
            drain_timeout_ms = drain_timeout.as_millis() as u64,
            "agent_subsystem shutdown exceeded drain_timeout_ms; exiting"
        );
    }
    if tokio::time::timeout(drain_timeout, state.shutdown_storage())
        .await
        .is_err()
    {
        lody_telemetry::tracing::warn!(
            drain_timeout_ms = drain_timeout.as_millis() as u64,
            "app-server storage shutdown exceeded drain_timeout_ms; exiting"
        );
    }
    state.shutdown.shutdown_scope(drain_timeout).await;
}

async fn run_server_until_exit(
    mut server: RunningAppServer,
    state: Arc<lody_app_server::router::AppServerState>,
    descriptor_dir: &std::path::Path,
    pid: u32,
    data_dir_lock: DataDirLock,
) -> ExitCode {
    let mut rpc_shutdown = false;
    let mut fatal_failure = false;
    tokio::select! {
        _ = wait_for_termination_signal() => {
            state.shutdown.advance_to_stopped();
        }
        _ = async {
            if state.shutdown.wait_draining().await.is_some() {
                state
                    .shutdown
                    .drive_drain_to_stopped(&state.diagnostics, state.ports.clock.as_ref())
                    .await;
            }
        } => {
            rpc_shutdown = true;
        }
        fatal = server.wait_fatal() => {
            if fatal.is_none()
                && !matches!(
                    state.shutdown.phase(),
                    lody_app_server::router::ServerPhase::Serving
                )
            {
                // Listener exited cleanly because an RPC shutdown already moved the
                // coordinator out of `Serving` before `drive_drain_to_stopped` returned.
                rpc_shutdown = true;
            } else {
                fatal_failure = true;
                state.shutdown.advance_to_stopped();
                match fatal {
                    Some(reason) => eprintln!("app-server listener exited fatally: {reason}"),
                    None => eprintln!("app-server listener task stopped unexpectedly"),
                }
            }
        }
    }
    AppServerEndpointMetadata::remove_if_pid(descriptor_dir, pid);
    if rpc_shutdown || fatal_failure {
        server.wait_for_exit().await;
    } else {
        server.shutdown().await;
    }
    shutdown_agent_subsystem_with_timeout(&state).await;
    drop(state);
    drop(data_dir_lock);
    if fatal_failure {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}

/// The desktop E2EE dispatch has large frames in unoptimized builds, and approving
/// a machine pairing overflowed tokio's 2 MiB worker default there.
const WORKER_STACK_BYTES: usize = 8 * 1024 * 1024;

fn main() -> std::io::Result<ExitCode> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(WORKER_STACK_BYTES)
        .build()?;
    let exit_code = runtime.block_on(run_command());
    runtime.shutdown_timeout(std::time::Duration::from_secs(1));
    Ok(exit_code)
}

async fn run_command() -> ExitCode {
    let cli = AppServerCli::parse();

    match cli.command {
        AppServerCommand::Serve {
            listen,
            data_dir,
            host_secret_stdin,
            defer_agent_subsystem,
            runner_token,
        } => {
            let host_env = match HostEnv::from_process() {
                Ok(env) => env,
                Err(err) => {
                    eprintln!("failed to read host environment: {err}");
                    return ExitCode::FAILURE;
                }
            };
            lody_engine::configure_daemon_loro_memory_budget(
                host_env.loro_max_heap_mb,
                lody_runtime::machine_monitor::effective_host_memory_bytes(),
            );
            if let Err(err) = std::thread::Builder::new()
                .name("lody-stale-scan-sweep".to_owned())
                .spawn(|| {
                    let removed = lody_engine::stable_unsynced::cleanup_stale_scan_temp_dirs(
                        &std::env::temp_dir(),
                    );
                    if removed > 0 {
                        lody_telemetry::tracing::debug!(
                            removed,
                            "cleaned stale stable-unsynced scan temp directories"
                        );
                    }
                })
            {
                lody_telemetry::tracing::debug!(
                    error = %err,
                    "failed to spawn stale scan temp sweep thread"
                );
            }
            let app_env = AppServerEnv::from_process();
            let effective_data_dir = data_dir.unwrap_or(host_env.data_dir.clone());
            let locks_dir = host_env.locks_dir(&effective_data_dir);

            let clock = Arc::new(SystemClock::new());
            let ids = Arc::new(SystemIdGenerator::new());
            let telemetry_clock = Arc::clone(&clock);
            let daemon_log_dir = effective_data_dir.join("logs");
            let effective_log_level = cli.log_level.or(host_env.log_level.clone());
            let telemetry_cfg = TelemetryConfig {
                level: effective_log_level,
                trace_enabled: host_env.log_trace,
                log_dir: Some(daemon_log_dir.clone()),
                stderr_enabled: true,
                text_log_enabled: true,
                trace_events_path: host_env.trace_events_path.clone(),
                now_epoch_ms: Some(Arc::new(move || telemetry_clock.now_epoch_ms().as_i64())),
                ..TelemetryConfig::default()
            };
            let _telemetry_guard = init_telemetry(telemetry_cfg);

            let listen_str = match listen.or(app_env.listen_endpoint) {
                Some(endpoint) => endpoint,
                None => {
                    match default_listen_endpoint(&effective_data_dir, host_env.home_dir.as_deref())
                    {
                        Ok(endpoint) => endpoint,
                        Err(err) => {
                            eprintln!("failed to resolve default listen endpoint: {err}");
                            return ExitCode::FAILURE;
                        }
                    }
                }
            };
            let target = match ListenTarget::parse(&listen_str) {
                Ok(t) => t,
                Err(err) => {
                    eprintln!("invalid listen target: {err}");
                    return ExitCode::FAILURE;
                }
            };

            let data_dir_lock = match DataDirLock::try_acquire_with_locks_dir(
                &effective_data_dir,
                &locks_dir,
                APP_SERVER_VERSION,
                APP_PROTOCOL_VERSION,
            ) {
                Ok(lock) => lock,
                Err(err) => {
                    if let Some(conflict) = err.as_conflict() {
                        eprintln!("{}", conflict.to_diagnostic_json());
                    } else {
                        eprintln!("{err}");
                    }
                    return ExitCode::FAILURE;
                }
            };

            let host_lease = HostEndpoint::resolve(&host_env, &effective_data_dir)
                .map_err(|err| PortError::new(PortErrorKind::Unavailable, err.to_string()))
                .and_then(|endpoint| {
                    let mode = if defer_agent_subsystem {
                        HostMode::Electron
                    } else {
                        HostMode::Foreground
                    };
                    let record =
                        HostRecord::current(ids.next_uuid(), mode, clock.now_epoch_ms().as_i64());
                    endpoint
                        .map(|endpoint| {
                            HostLease::acquire(
                                &endpoint,
                                record,
                                host_env.host_lease_lender().as_ref(),
                            )
                        })
                        .transpose()
                });
            // Bound for the whole run: the lease must outlive the server state dropped below.
            let _host_lease = match host_lease {
                Ok(lease) => lease,
                Err(err) => {
                    eprintln!("cannot start lody-app-server: {}", err.message);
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
            let descriptor_dir = effective_data_dir.clone();
            let mut assembly_cfg = AppServerAssemblyConfig::new(
                effective_data_dir,
                host_secret,
                effective_runner,
                clock,
                ids,
            );
            assembly_cfg.reverse_rpc_timeout = Duration::from_secs(10);
            assembly_cfg.daemon_config.host_env = Some(host_env.clone());
            assembly_cfg.daemon_config.e2ee_remote_control_enabled = false;
            if defer_agent_subsystem {
                assembly_cfg.initial_agent_subsystem_enabled = false;
                assembly_cfg.desktop_host_managed = true;
                assembly_cfg.daemon_config.desktop_host_managed = true;
                #[cfg(feature = "desktop-next")]
                {
                    assembly_cfg.spawned_desktop_host = host_secret_stdin;
                }
            }
            let state = match build_assembled_server_state(assembly_cfg).await {
                Ok(st) => st,
                Err(err) => {
                    eprintln!("failed to initialize app-server state: {err}");
                    drop(data_dir_lock);
                    return ExitCode::FAILURE;
                }
            };

            let pid = std::process::id();
            match target {
                ListenTarget::Stdio => {
                    let res = {
                        let stdio_state = Arc::clone(&state);
                        let stdio_fut = async move {
                            let out =
                                lody_app_server::transport::serve_stdio(Arc::clone(&stdio_state))
                                    .await;
                            stdio_state.shutdown.advance_to_stopped();
                            out
                        };
                        let driver_state = Arc::clone(&state);
                        let driver_fut = async move {
                            tokio::select! {
                                _ = wait_for_termination_signal() => {
                                    driver_state.shutdown.advance_to_stopped();
                                }
                                _ = async {
                                    if driver_state.shutdown.wait_draining().await.is_some() {
                                        driver_state
                                            .shutdown
                                            .drive_drain_to_stopped(
                                                &driver_state.diagnostics,
                                                driver_state.ports.clock.as_ref(),
                                            )
                                            .await;
                                    }
                                } => {}
                                _ = driver_state.shutdown.wait_stopped() => {}
                            }
                        };
                        tokio::pin!(stdio_fut);
                        tokio::pin!(driver_fut);
                        tokio::select! {
                            out = &mut stdio_fut => {
                                driver_fut.await;
                                out
                            }
                            () = &mut driver_fut => {
                                let budget = configured_drain_timeout(&state).min(Duration::from_millis(250));
                                tokio::time::timeout(budget, &mut stdio_fut)
                                    .await
                                    .unwrap_or(Ok(()))
                            }
                        }
                    };
                    shutdown_agent_subsystem_with_timeout(&state).await;
                    drop(state);
                    drop(data_dir_lock);
                    if let Err(err) = res {
                        eprintln!("stdio transport failed: {err}");
                        return ExitCode::FAILURE;
                    }
                    ExitCode::SUCCESS
                }
                ListenTarget::UnixSocket(path) => {
                    let server = match start_uds_server(&path, Arc::clone(&state)) {
                        Ok(s) => s,
                        Err(err) => {
                            eprintln!("failed to start UDS raw pipe server: {err}");
                            state.agent_subsystem.shutdown().await;
                            state.shutdown_storage().await;
                            drop(state);
                            drop(data_dir_lock);
                            return ExitCode::FAILURE;
                        }
                    };
                    let meta = AppServerEndpointMetadata {
                        pid,
                        endpoint: server.endpoint.to_endpoint_uri(),
                        protocol_version: APP_PROTOCOL_VERSION,
                        version: APP_SERVER_VERSION.to_string(),
                        transport: "raw-pipe-v1".to_string(),
                    };
                    if let Err(err) =
                        AppServerEndpointMetadata::write_atomic(&descriptor_dir, &meta)
                    {
                        eprintln!("failed to write app-server.json: {err}");
                        server.shutdown().await;
                        state.agent_subsystem.shutdown().await;
                        state.shutdown_storage().await;
                        drop(state);
                        drop(data_dir_lock);
                        return ExitCode::FAILURE;
                    }
                    lody_telemetry::tracing::info!(
                        socket = %path.display(),
                        pid,
                        version = APP_SERVER_VERSION,
                        "lody-app-server listening over raw Unix Domain Socket"
                    );
                    let exit =
                        run_server_until_exit(server, state, &descriptor_dir, pid, data_dir_lock)
                            .await;
                    append_daily_jsonl_sync(
                        &daemon_log_dir,
                        SystemClock::new().now_epoch_ms().as_i64(),
                        &lody_telemetry::tracing::Level::INFO,
                        "lody_app_server::lifecycle",
                        &format!("app-server exited pid={pid}"),
                    );
                    exit
                }
                ListenTarget::NamedPipe(pipe_name) => {
                    let server = match start_named_pipe_server(&pipe_name, Arc::clone(&state)) {
                        Ok(s) => s,
                        Err(err) => {
                            eprintln!("failed to start Named Pipe raw server: {err}");
                            state.agent_subsystem.shutdown().await;
                            state.shutdown_storage().await;
                            drop(state);
                            drop(data_dir_lock);
                            return ExitCode::FAILURE;
                        }
                    };
                    let meta = AppServerEndpointMetadata {
                        pid,
                        endpoint: server.endpoint.to_endpoint_uri(),
                        protocol_version: APP_PROTOCOL_VERSION,
                        version: APP_SERVER_VERSION.to_string(),
                        transport: "raw-pipe-v1".to_string(),
                    };
                    if let Err(err) =
                        AppServerEndpointMetadata::write_atomic(&descriptor_dir, &meta)
                    {
                        eprintln!("failed to write app-server.json: {err}");
                        server.shutdown().await;
                        state.agent_subsystem.shutdown().await;
                        state.shutdown_storage().await;
                        drop(state);
                        drop(data_dir_lock);
                        return ExitCode::FAILURE;
                    }
                    lody_telemetry::tracing::info!(
                        pipe = %pipe_name,
                        pid,
                        version = APP_SERVER_VERSION,
                        "lody-app-server listening over raw Windows Named Pipe"
                    );
                    let exit =
                        run_server_until_exit(server, state, &descriptor_dir, pid, data_dir_lock)
                            .await;
                    append_daily_jsonl_sync(
                        &daemon_log_dir,
                        SystemClock::new().now_epoch_ms().as_i64(),
                        &lody_telemetry::tracing::Level::INFO,
                        "lody_app_server::lifecycle",
                        &format!("app-server exited pid={pid}"),
                    );
                    exit
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_default_listen_endpoint_uses_named_pipe_uri() {
        let dir = std::path::Path::new("/tmp/lody-win-pipe-test");
        let uri = default_windows_pipe_endpoint(dir);
        assert!(
            uri.starts_with(r"pipe://\\.\pipe\lody-app-server-"),
            "{uri}"
        );
        let target = ListenTarget::parse(&uri).expect("parse pipe uri");
        match target {
            ListenTarget::NamedPipe(pipe_name) => {
                assert!(pipe_name.starts_with(r"\\.\pipe\lody-app-server-"));
                lody_win_pipe_acl::validate_pipe_name(&pipe_name).expect("valid pipe name");
            }
            other => panic!("expected NamedPipe target, got {other:?}"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_default_socket_path_uses_private_short_dir_when_data_dir_exceeds_sun_path() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("tempdir");
        let short_data = dir.path().join("d");
        let short_sock = default_socket_path(&short_data, Some(dir.path())).expect("short path");
        assert_eq!(short_sock, short_data.join("run").join("app-server.sock"));

        let long_data = dir.path().join("x".repeat(120));
        let home_dir = dir.path().join("home");
        std::fs::create_dir_all(&home_dir).expect("mkdir home");
        std::fs::set_permissions(&home_dir, std::fs::Permissions::from_mode(0o700))
            .expect("chmod home");
        let fallback_sock =
            default_socket_path(&long_data, Some(&home_dir)).expect("private fallback path");
        assert_eq!(
            fallback_sock.file_name().and_then(|s| s.to_str()),
            Some("app.sock")
        );
        assert!(
            fallback_sock.as_os_str().as_encoded_bytes().len()
                < lody_app_server::transport::max_sun_path_bytes()
        );
        let parent_mode = std::fs::metadata(fallback_sock.parent().expect("parent"))
            .expect("stat parent")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(parent_mode, 0o700);
    }
}
