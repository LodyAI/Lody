#![forbid(unsafe_code)]

mod doctor;

use lody_app::ApplicationService;
use lody_entry::{
    DaemonHostConfig, DispatchPlan, McpRequestContext, OneShotAction, execute_offline_oneshot,
    format_restore_machine_id_error, format_restore_machine_id_output, parse_cli_args,
    probe_live_daemon, run_daemon_runner_foreground, run_mcp_stdio_bridge,
    serve_local_daemon_with_remote_sync, start_daemon_detached, stop_running_daemon,
    try_execute_via_live_daemon,
};
use lody_env::{HostEnv, McpStdioEnv};
use lody_ports::{
    BackendPort, ClockPort, DataPlaneSyncPort, IdGeneratorPort, MachineIdentityPort, PortErrorKind,
    PortResult, RemoteSyncBridge, SessionId, StorageLeaseMode, WorkspaceId,
};
use lody_runtime::{DaemonRuntime, SystemClock, SystemIdGenerator};
use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

#[cfg(feature = "connected")]
fn load_backend_profile(base_data_dir: &std::path::Path) -> Option<Arc<dyn BackendPort>> {
    let profile_path = base_data_dir.join("backend-profile.json");
    let raw = std::fs::read_to_string(profile_path).ok()?;
    let profile: lody_ports::BackendProfile = serde_json::from_str(&raw).ok()?;
    let cred_path = profile
        .isolated_data_dir(base_data_dir)
        .join("credentials.json");
    let bearer_token = std::fs::read_to_string(cred_path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|val| {
            val.get("token")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        });
    Some(Arc::new(
        lody_backend::ConnectedBackend::new(profile).with_bearer_token(bearer_token),
    ))
}

#[cfg(not(feature = "connected"))]
fn load_backend_profile(_base_data_dir: &std::path::Path) -> Option<Arc<dyn BackendPort>> {
    None
}

#[cfg(feature = "connected")]
fn build_remote_sync_bridge(
    host_env: &HostEnv,
    effective_data_dir: &std::path::Path,
) -> Option<Arc<dyn RemoteSyncBridge>> {
    let cloud_env = lody_backend::CloudEnvConfig {
        is_cloud_platform: host_env.platform == lody_env::InstallationPlatform::Cloud,
        auth_url: host_env.auth_url.clone(),
        auth_site_url: host_env.auth_site_url.clone(),
        server_url: host_env.server_url.clone(),
        loro_streams_ws_enabled: host_env.loro_streams_ws_enabled,
        https_proxy: host_env.https_proxy.clone(),
        no_proxy: host_env.no_proxy.clone(),
    };
    lody_backend::CloudSyncBridge::from_env_and_data_dir(cloud_env, effective_data_dir)
        .map(|b| b as Arc<dyn RemoteSyncBridge>)
}

#[cfg(not(feature = "connected"))]
fn build_remote_sync_bridge(
    _host_env: &HostEnv,
    _effective_data_dir: &std::path::Path,
) -> Option<Arc<dyn RemoteSyncBridge>> {
    None
}

fn resolve_effective_data_dir(host_env: &HostEnv) -> (PathBuf, Option<Arc<dyn BackendPort>>) {
    let backend = load_backend_profile(&host_env.data_dir);
    let effective = match &backend {
        Some(b) => b.profile().isolated_data_dir(&host_env.data_dir),
        None => host_env.data_dir.clone(),
    };
    (effective, backend)
}

fn build_identity_store(
    host_env: &HostEnv,
    effective_data_dir: &std::path::Path,
    has_isolated_backend_profile: bool,
    clock: Arc<dyn ClockPort>,
) -> Arc<LocalMachineIdentityStore> {
    Arc::new(
        LocalMachineIdentityStore::new(MachineIdentityConfig {
            data_dir: effective_data_dir.to_path_buf(),
            is_default_data_dir: host_env.is_default_data_dir && !has_isolated_backend_profile,
            namespace: host_env.platform.namespace().to_string(),
            user_identity: host_env.user_identity.clone(),
            state_anchor_dir: host_env.state_anchor_dir.clone(),
            platform: HostEnv::os_platform_tag(),
        })
        .with_clock(clock),
    )
}

fn compose_runtime(
    host_env: &HostEnv,
    effective_data_dir: PathBuf,
    backend: Option<Arc<dyn BackendPort>>,
    lease_mode: StorageLeaseMode,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
) -> PortResult<(DaemonRuntime, Arc<dyn DataPlaneSyncPort>)> {
    let mut cfg = DaemonHostConfig::new(effective_data_dir, clock, ids);
    cfg.has_isolated_backend_profile = backend.is_some();
    cfg.host_env = Some(host_env.clone());
    cfg.backend = backend;
    cfg.storage_lease_mode = lease_mode;
    cfg.enable_mcp_stdio_mount = true;

    let host = lody_entry::open_standard_daemon_host!(
        config: cfg,
        in_memory_hub: None,
        sorbet_control: None,
        e2ee_trust: None,
        e2ee_remote_control_enabled: false,
    )?;
    let (_machine_id, runtime, _service, engine_hub) = host.into_parts();
    Ok(((*runtime).clone(), engine_hub as Arc<dyn DataPlaneSyncPort>))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cli_log_level, cli_args) = match doctor::extract_global_log_level(&args) {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    let doctor_action = match doctor::parse_doctor_args(&cli_args) {
        Some(Ok(doctor::DoctorAction::Help)) => {
            doctor::print_doctor_help();
            return ExitCode::SUCCESS;
        }
        Some(Ok(doctor::DoctorAction::RunDaemon { json })) => Some(json),
        Some(Err(err)) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
        None => None,
    };

    let plan = if doctor_action.is_some() {
        None
    } else {
        let p = match parse_cli_args(&cli_args) {
            Ok(p) => p,
            Err(err) => {
                eprintln!("{err}");
                return ExitCode::from(2);
            }
        };
        if p == DispatchPlan::PrintVersion {
            println!("lody {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        Some(p)
    };

    let host_env = match HostEnv::from_process() {
        Ok(env) => env,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    let (effective_data_dir, backend) = resolve_effective_data_dir(&host_env);
    let is_foreground_daemon = matches!(
        plan,
        Some(DispatchPlan::RunDaemonForeground | DispatchPlan::RunDaemonRunner)
    );
    let process_scope = match plan {
        Some(DispatchPlan::RunDaemonRunner) => "lody_daemon::runner",
        _ => "lody_daemon::process",
    };
    let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
    let started_at_ms = clock.now_epoch_ms().as_i64();
    let daemon_log_dir = is_foreground_daemon.then(|| effective_data_dir.join("logs"));
    let effective_log_level = cli_log_level.or_else(|| host_env.log_level.clone());
    let telemetry_clock = Arc::clone(&clock);
    let _telemetry_guard = lody_telemetry::init_telemetry(lody_telemetry::TelemetryConfig {
        level: effective_log_level.clone(),
        trace_enabled: host_env.log_trace,
        log_dir: daemon_log_dir.clone(),
        stderr_enabled: is_foreground_daemon || effective_log_level.is_some() || host_env.log_trace,
        trace_events_path: host_env.trace_events_path.clone(),
        now_epoch_ms: Some(Arc::new(move || telemetry_clock.now_epoch_ms().as_i64())),
        ..lody_telemetry::TelemetryConfig::default()
    });
    if let Some(json) = doctor_action {
        return doctor::run_doctor_daemon(&effective_data_dir, clock.as_ref(), json);
    }
    let Some(plan) = plan else {
        return ExitCode::FAILURE;
    };
    let record_daemon_exit = |code: i32, reason: Option<&str>| {
        if let Some(log_dir) = &daemon_log_dir {
            let now_ms = clock.now_epoch_ms().as_i64();
            let uptime_ms = now_ms.saturating_sub(started_at_ms);
            let level = if code == 0 {
                lody_telemetry::tracing::Level::INFO
            } else {
                lody_telemetry::tracing::Level::ERROR
            };
            let msg = match reason {
                Some(r) => format!(
                    "[process-exit] exiting with code={code} pid={} uptimeMs={uptime_ms} reason={r}",
                    std::process::id()
                ),
                None => format!(
                    "[process-exit] exiting with code={code} pid={} uptimeMs={uptime_ms}",
                    std::process::id()
                ),
            };
            lody_telemetry::append_daily_log_sync(log_dir, now_ms, &level, process_scope, &msg);
            lody_telemetry::append_daily_jsonl_sync(log_dir, now_ms, &level, process_scope, &msg);
        }
    };

    match plan {
        DispatchPlan::PrintVersion => ExitCode::SUCCESS,
        DispatchPlan::StartDaemonBackground => {
            match start_daemon_detached(&effective_data_dir, clock.as_ref()) {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        DispatchPlan::StopDaemon => {
            match stop_running_daemon(&effective_data_dir, clock.as_ref()) {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        DispatchPlan::RunDaemonRunner => {
            let current_exe = match std::env::current_exe() {
                Ok(p) => p,
                Err(err) => {
                    let msg = format!("resolve current_exe: {err}");
                    record_daemon_exit(1, Some(&msg));
                    eprintln!("{msg}");
                    return ExitCode::FAILURE;
                }
            };
            match run_daemon_runner_foreground(
                &effective_data_dir,
                &current_exe,
                env!("CARGO_PKG_VERSION"),
                clock.as_ref(),
            ) {
                Ok(()) => {
                    record_daemon_exit(0, None);
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    record_daemon_exit(1, Some(&err.to_string()));
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        DispatchPlan::Login { server, json } => {
            #[cfg(feature = "connected")]
            {
                let network = lody_ports::BackendNetworkPolicy {
                    custom_ca_bundle_path: None,
                    https_proxy: host_env.https_proxy.clone(),
                    no_proxy: Vec::new(),
                    connect_timeout_ms: Some(10_000),
                };
                match lody_backend::discover_backend_profile(&server, network).and_then(|profile| {
                    lody_backend::save_backend_profile(&host_env.data_dir, &profile)?;
                    Ok(profile)
                }) {
                    Ok(profile) => {
                        if json {
                            println!(
                                "{}",
                                serde_json::json!({
                                    "ok": true,
                                    "profileId": profile.profile_id.0,
                                    "origin": profile.server_origin,
                                    "isolatedDataDir": profile.isolated_data_dir(&host_env.data_dir),
                                })
                            );
                        } else {
                            println!(
                                "Configured backend profile {} for {}",
                                profile.profile_id.0, profile.server_origin
                            );
                        }
                        ExitCode::SUCCESS
                    }
                    Err(err) => {
                        if json {
                            println!(
                                "{}",
                                serde_json::json!({ "ok": false, "error": err.message })
                            );
                        } else {
                            eprintln!("{}", err.message);
                        }
                        ExitCode::FAILURE
                    }
                }
            }
            #[cfg(not(feature = "connected"))]
            {
                drop(server);
                let msg = "connected backend feature is disabled in this local-only build";
                if json {
                    println!("{{\"ok\":false,\"error\":\"{msg}\"}}");
                } else {
                    eprintln!("{msg}");
                }
                ExitCode::FAILURE
            }
        }
        DispatchPlan::Logout { json } => {
            #[cfg(feature = "connected")]
            {
                match lody_backend::clear_backend_profile(&host_env.data_dir) {
                    Ok(removed) => {
                        if json {
                            println!("{}", serde_json::json!({ "ok": true, "removed": removed }));
                        } else if removed {
                            println!("Cleared configured backend profile.");
                        } else {
                            println!("No backend profile configured.");
                        }
                        ExitCode::SUCCESS
                    }
                    Err(err) => {
                        if json {
                            println!(
                                "{}",
                                serde_json::json!({ "ok": false, "error": err.message })
                            );
                        } else {
                            eprintln!("{}", err.message);
                        }
                        ExitCode::FAILURE
                    }
                }
            }
            #[cfg(not(feature = "connected"))]
            {
                let msg = "connected backend feature is disabled in this local-only build";
                if json {
                    println!("{{\"ok\":false,\"error\":\"{msg}\"}}");
                } else {
                    eprintln!("{msg}");
                }
                ExitCode::FAILURE
            }
        }
        DispatchPlan::RunDaemonForeground => {
            if probe_live_daemon(&effective_data_dir).is_some() {
                let msg = format!("a live lody daemon already owns {:?}", effective_data_dir);
                record_daemon_exit(1, Some(&msg));
                eprintln!("{msg}");
                return ExitCode::FAILURE;
            }
            let tokio_rt = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(err) => {
                    record_daemon_exit(1, Some(&err.to_string()));
                    eprintln!("{err}");
                    return ExitCode::FAILURE;
                }
            };
            let exit_res = tokio_rt.block_on(async {
                let (runtime, data_plane) = match compose_runtime(
                    &host_env,
                    effective_data_dir.clone(),
                    backend,
                    StorageLeaseMode::OnlineHost,
                    Arc::clone(&clock),
                    Arc::clone(&ids),
                ) {
                    Ok((rt, dp)) => (Arc::new(rt), dp),
                    Err(err) => return Err(err.to_string()),
                };
                let home_dir = host_env
                    .home_dir
                    .clone()
                    .unwrap_or_else(|| effective_data_dir.clone());
                let remote_sync = build_remote_sync_bridge(&host_env, &effective_data_dir);
                if let Err(err) = runtime.start_sorbet_store_mirror().await
                    && err.kind != PortErrorKind::CapabilityUnavailable
                {
                    lody_telemetry::tracing::warn!(
                        error = %err.message,
                        "failed to start sorbet store mirror subscription"
                    );
                }
                let svc = Arc::clone(&runtime) as Arc<dyn ApplicationService>;
                serve_local_daemon_with_remote_sync(
                    &effective_data_dir,
                    &home_dir,
                    host_env.platform.namespace(),
                    env!("CARGO_PKG_VERSION"),
                    !host_env.mcp_http_disabled,
                    svc,
                    Some(data_plane),
                    remote_sync,
                )
                .await
                .map_err(|err| err.to_string())
            });
            match exit_res {
                Ok(()) => {
                    record_daemon_exit(0, None);
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    record_daemon_exit(1, Some(&err));
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        DispatchPlan::OneShot(OneShotAction::MachineRestoreId { machine_id, json }) => {
            let active_host_pid = probe_live_daemon(&effective_data_dir).map(|m| m.pid);
            let identity_store = build_identity_store(
                &host_env,
                &effective_data_dir,
                backend.is_some(),
                Arc::clone(&clock),
            );
            match identity_store.restore_local_machine_id(&machine_id, active_host_pid) {
                Ok(outcome) => match format_restore_machine_id_output(&outcome, json) {
                    Ok(rendered) => {
                        println!("{rendered}");
                        ExitCode::SUCCESS
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
                Err(err) => {
                    let rendered = format_restore_machine_id_error(&err.message, json);
                    if json {
                        println!("{rendered}");
                    } else {
                        eprintln!("{rendered}");
                    }
                    ExitCode::FAILURE
                }
            }
        }
        DispatchPlan::OneShot(OneShotAction::McpStdio) => {
            let mcp_env = match McpStdioEnv::from_process() {
                Ok(env) => env,
                Err(err) => {
                    eprintln!("{err}");
                    return ExitCode::from(2);
                }
            };
            let ctx = McpRequestContext {
                session_id: SessionId(mcp_env.session_id),
                workspace_id: WorkspaceId(mcp_env.workspace_id),
                machine_id: mcp_env.machine_id,
                workdir: mcp_env.workdir,
            };
            match run_mcp_stdio_bridge(
                &effective_data_dir,
                mcp_env.socket_path_override.as_deref(),
                &ctx,
            ) {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        DispatchPlan::OneShot(action) => {
            if let Some(live_result) = try_execute_via_live_daemon(&effective_data_dir, &action) {
                return match live_result {
                    Ok(out) => {
                        println!("{out}");
                        ExitCode::SUCCESS
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                };
            }
            let runtime = match compose_runtime(
                &host_env,
                effective_data_dir.clone(),
                backend,
                StorageLeaseMode::StorageOnly,
                Arc::clone(&clock),
                Arc::clone(&ids),
            ) {
                Ok((rt, _)) => rt,
                Err(err) if err.kind == PortErrorKind::Conflict => {
                    if let Some(live_result) =
                        try_execute_via_live_daemon(&effective_data_dir, &action)
                    {
                        return match live_result {
                            Ok(out) => {
                                println!("{out}");
                                ExitCode::SUCCESS
                            }
                            Err(e) => {
                                eprintln!("{e}");
                                ExitCode::FAILURE
                            }
                        };
                    }
                    eprintln!("{err}");
                    return ExitCode::FAILURE;
                }
                Err(err) => {
                    eprintln!("{err}");
                    return ExitCode::FAILURE;
                }
            };
            match execute_offline_oneshot(&runtime, action) {
                Ok(out) => {
                    println!("{out}");
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
    }
}
