#![forbid(unsafe_code)]

use lody::doctor;
#[cfg(feature = "connected")]
use lody::e2ee_wiring;

use lody_app::ApplicationService;
use lody_entry::{
    DaemonHostConfig, DispatchPlan, LocalDaemonOptions, McpRequestContext, OneShotAction,
    execute_offline_oneshot, format_restore_machine_id_error, format_restore_machine_id_output,
    parse_cli_args, probe_live_daemon, run_daemon_runner_foreground, run_mcp_stdio_bridge,
    serve_local_daemon_with_options, start_daemon_detached, stop_running_daemon,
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
fn load_server_backend_for_profile(
    base_data_dir: &std::path::Path,
    profile: &lody_backend::ServerProfile,
    clock: Arc<dyn ClockPort>,
) -> Option<Arc<dyn BackendPort>> {
    let bearer_token = lody_backend::load_server_bearer_token(base_data_dir, profile);
    let control =
        lody_backend::ConvexControlBackend::from_profile(profile.clone(), bearer_token, clock)
            .ok()?;
    Some(Arc::new(lody_backend::ControlBackendPortAdapter::new(
        Arc::new(control),
    )))
}

#[cfg(feature = "connected")]
fn cloud_env_from_host(host_env: &HostEnv) -> lody_backend::CloudEnvConfig {
    lody_backend::CloudEnvConfig {
        is_cloud_platform: host_env.platform == lody_env::InstallationPlatform::Cloud,
        auth_url: host_env.auth_url.clone(),
        auth_site_url: host_env.auth_site_url.clone(),
        server_url: host_env.server_url.clone(),
        loro_streams_ws_enabled: host_env.loro_streams_ws_enabled,
        https_proxy: host_env.https_proxy.clone(),
        no_proxy: host_env.no_proxy.clone(),
    }
}

struct ResolvedBackendComposition {
    effective_data_dir: PathBuf,
    has_isolated_backend_profile: bool,
    backend: Option<Arc<dyn BackendPort>>,
    remote_sync: Option<Arc<dyn RemoteSyncBridge>>,
}

#[cfg(feature = "connected")]
fn resolve_connected_composition(
    host_env: &HostEnv,
    clock: &Arc<dyn ClockPort>,
) -> PortResult<(
    ResolvedBackendComposition,
    Option<Arc<lody_backend::CloudSyncBridge>>,
)> {
    let cloud_env = cloud_env_from_host(host_env);
    if let Some(profile) = lody_backend::load_server_profile(&host_env.data_dir)? {
        let effective_data_dir = profile.scoped_data_dir(&host_env.data_dir);
        let has_isolated_backend_profile = !profile.server_id.is_official_cloud();
        let bridge = lody_backend::CloudSyncBridge::from_profile_and_env(
            &profile,
            &cloud_env,
            &effective_data_dir,
        )?;
        let (backend, remote_sync) = match &bridge {
            Some(b) => (
                Some(b.backend_port(Arc::clone(clock))?),
                Some(Arc::clone(b) as Arc<dyn RemoteSyncBridge>),
            ),
            None => (
                load_server_backend_for_profile(&host_env.data_dir, &profile, Arc::clone(clock)),
                None,
            ),
        };
        return Ok((
            ResolvedBackendComposition {
                effective_data_dir,
                has_isolated_backend_profile,
                backend,
                remote_sync,
            },
            bridge,
        ));
    }

    let bridge =
        lody_backend::CloudSyncBridge::from_env_and_data_dir(cloud_env, &host_env.data_dir);
    let backend = bridge
        .as_ref()
        .and_then(|b| match b.backend_port(Arc::clone(clock)) {
            Ok(port) => Some(port),
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err.message,
                    "failed to initialize cloud backend port from HostEnv"
                );
                None
            }
        });
    let remote_sync = bridge
        .as_ref()
        .map(|b| Arc::clone(b) as Arc<dyn RemoteSyncBridge>);
    Ok((
        ResolvedBackendComposition {
            effective_data_dir: host_env.data_dir.clone(),
            has_isolated_backend_profile: false,
            backend,
            remote_sync,
        },
        bridge,
    ))
}

#[cfg(feature = "connected")]
fn resolve_backend_with_bridge(
    host_env: &HostEnv,
    clock: &Arc<dyn ClockPort>,
) -> PortResult<(
    ResolvedBackendComposition,
    Option<Arc<lody_backend::CloudSyncBridge>>,
)> {
    resolve_connected_composition(host_env, clock)
}

#[cfg(all(feature = "connected", test))]
fn resolve_backend_composition(
    host_env: &HostEnv,
    clock: &Arc<dyn ClockPort>,
) -> PortResult<ResolvedBackendComposition> {
    resolve_connected_composition(host_env, clock).map(|(resolved, _)| resolved)
}

#[cfg(not(feature = "connected"))]
fn resolve_backend_composition(
    host_env: &HostEnv,
    _clock: &Arc<dyn ClockPort>,
) -> PortResult<ResolvedBackendComposition> {
    Ok(ResolvedBackendComposition {
        effective_data_dir: host_env.data_dir.clone(),
        has_isolated_backend_profile: false,
        backend: None,
        remote_sync: None,
    })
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

#[cfg(feature = "connected")]
#[allow(clippy::too_many_arguments)]
fn compose_runtime_connected(
    host_env: &HostEnv,
    effective_data_dir: PathBuf,
    has_isolated_backend_profile: bool,
    backend: Option<Arc<dyn BackendPort>>,
    lease_mode: StorageLeaseMode,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
) -> PortResult<(
    DaemonRuntime,
    Arc<lody_engine::LoroEngineHub>,
    e2ee_wiring::WiredE2eeBundle,
)> {
    let machine_id = build_identity_store(
        host_env,
        &effective_data_dir,
        has_isolated_backend_profile,
        Arc::clone(&clock),
    )
    .get_or_create_machine_id()?;
    let bundle = e2ee_wiring::WiredE2eeBundle::prepare(
        host_env,
        &effective_data_dir,
        machine_id.0,
        Arc::clone(&clock),
    )?;
    let mut cfg = DaemonHostConfig::new(effective_data_dir, clock, ids);
    cfg.has_isolated_backend_profile = has_isolated_backend_profile;
    cfg.host_env = Some(host_env.clone());
    cfg.backend = backend;
    cfg.storage_lease_mode = lease_mode;
    cfg.enable_mcp_stdio_mount = true;
    cfg.launch_mode = Some("daemon".to_string());

    let host = lody_entry::open_standard_daemon_host!(
        config: cfg,
        in_memory_hub: None,
        sorbet_control: None,
        e2ee_trust: Some(Arc::clone(&bundle.trust)),
        e2ee_remote_control_enabled: true,
    )?;
    let (_machine_id, runtime, _service, engine_hub) = host.into_parts();
    Ok(((*runtime).clone(), engine_hub, bundle))
}

#[cfg(any(not(feature = "connected"), test))]
fn compose_runtime(
    host_env: &HostEnv,
    effective_data_dir: PathBuf,
    has_isolated_backend_profile: bool,
    backend: Option<Arc<dyn BackendPort>>,
    lease_mode: StorageLeaseMode,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
) -> PortResult<(DaemonRuntime, Arc<lody_engine::LoroEngineHub>)> {
    let mut cfg = DaemonHostConfig::new(effective_data_dir, clock, ids);
    cfg.has_isolated_backend_profile = has_isolated_backend_profile;
    cfg.host_env = Some(host_env.clone());
    cfg.backend = backend;
    cfg.storage_lease_mode = lease_mode;
    cfg.enable_mcp_stdio_mount = true;
    cfg.launch_mode = Some("daemon".to_string());

    let host = lody_entry::open_standard_daemon_host!(
        config: cfg,
        in_memory_hub: None,
        sorbet_control: None,
        e2ee_trust: None,
        e2ee_remote_control_enabled: false,
    )?;
    let (_machine_id, runtime, _service, engine_hub) = host.into_parts();
    Ok(((*runtime).clone(), engine_hub))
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
    let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
    #[cfg(feature = "connected")]
    let (
        ResolvedBackendComposition {
            effective_data_dir,
            has_isolated_backend_profile,
            backend,
            remote_sync,
        },
        cloud_bridge,
    ) = if matches!(
        plan,
        Some(DispatchPlan::Login { .. } | DispatchPlan::Logout { .. })
    ) {
        (
            ResolvedBackendComposition {
                effective_data_dir: host_env.data_dir.clone(),
                has_isolated_backend_profile: false,
                backend: None,
                remote_sync: None,
            },
            None,
        )
    } else {
        match resolve_backend_with_bridge(&host_env, &clock) {
            Ok(resolved) => resolved,
            Err(err) => {
                eprintln!("{err}");
                return ExitCode::FAILURE;
            }
        }
    };
    #[cfg(not(feature = "connected"))]
    let ResolvedBackendComposition {
        effective_data_dir,
        has_isolated_backend_profile,
        backend,
        remote_sync,
    } = if matches!(
        plan,
        Some(DispatchPlan::Login { .. } | DispatchPlan::Logout { .. })
    ) {
        ResolvedBackendComposition {
            effective_data_dir: host_env.data_dir.clone(),
            has_isolated_backend_profile: false,
            backend: None,
            remote_sync: None,
        }
    } else {
        match resolve_backend_composition(&host_env, &clock) {
            Ok(resolved) => resolved,
            Err(err) => {
                eprintln!("{err}");
                return ExitCode::FAILURE;
            }
        }
    };
    let is_foreground_daemon = matches!(
        plan,
        Some(DispatchPlan::RunDaemonForeground { .. } | DispatchPlan::RunDaemonRunner)
    );
    let process_scope = match plan {
        Some(DispatchPlan::RunDaemonRunner) => "lody_daemon::runner",
        _ => "lody_daemon::process",
    };
    let started_at_ms = clock.now_epoch_ms().as_i64();
    let daemon_log_dir = is_foreground_daemon.then(|| effective_data_dir.join("logs"));
    let effective_log_level = cli_log_level.or_else(|| host_env.log_level.clone());
    let telemetry_clock = Arc::clone(&clock);
    let _telemetry_guard = lody_telemetry::init_telemetry(lody_telemetry::TelemetryConfig {
        level: effective_log_level.clone(),
        trace_enabled: host_env.log_trace,
        log_dir: daemon_log_dir.clone(),
        stderr_enabled: is_foreground_daemon || effective_log_level.is_some() || host_env.log_trace,
        text_log_enabled: is_foreground_daemon,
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
                match lody_backend::discover_server_profile_blocking(&server, network).and_then(
                    |profile| {
                        lody_backend::save_server_profile(&host_env.data_dir, &profile)?;
                        Ok(profile)
                    },
                ) {
                    Ok(profile) => {
                        if json {
                            println!(
                                "{}",
                                serde_json::json!({
                                    "ok": true,
                                    "serverId": profile.server_id.0,
                                    "origin": profile.server_origin,
                                    "dataDir": profile.scoped_data_dir(&host_env.data_dir),
                                })
                            );
                        } else {
                            println!(
                                "Configured server profile {} for {}",
                                profile.server_id.0, profile.server_origin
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
                match lody_backend::clear_server_profile(&host_env.data_dir) {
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
        DispatchPlan::RunDaemonForeground { exit_on_stdin_eof } => {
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
                #[cfg(feature = "connected")]
                let (runtime, engine_hub, e2ee_bundle) = match compose_runtime_connected(
                    &host_env,
                    effective_data_dir.clone(),
                    has_isolated_backend_profile,
                    backend,
                    StorageLeaseMode::OnlineHost,
                    Arc::clone(&clock),
                    Arc::clone(&ids),
                ) {
                    Ok((rt, hub, bundle)) => (Arc::new(rt), hub, bundle),
                    Err(err) => return Err(err.to_string()),
                };
                #[cfg(not(feature = "connected"))]
                let (runtime, engine_hub) = match compose_runtime(
                    &host_env,
                    effective_data_dir.clone(),
                    has_isolated_backend_profile,
                    backend,
                    StorageLeaseMode::OnlineHost,
                    Arc::clone(&clock),
                    Arc::clone(&ids),
                ) {
                    Ok((rt, hub)) => (Arc::new(rt), hub),
                    Err(err) => return Err(err.to_string()),
                };
                #[cfg(feature = "connected")]
                if let Err(err) = e2ee_bundle
                    .bind_and_restore(&runtime, Arc::clone(&engine_hub), cloud_bridge.as_ref())
                    .await
                {
                    return Err(format!("failed to initialize e2ee daemon wiring: {err}"));
                }
                #[cfg(feature = "connected")]
                let daemon_shutdown = tokio_util::sync::CancellationToken::new();
                #[cfg(feature = "connected")]
                let rpc_supervisor = match e2ee_bundle.start_streams_rpc_supervisor(
                    Arc::clone(&runtime),
                    lody_backend::E2eeRpcLiveMode::Sse,
                    daemon_shutdown.child_token(),
                ) {
                    Ok(handle) => handle,
                    Err(err) => return Err(format!("failed to start e2ee streams rpc: {err}")),
                };
                let data_plane: Arc<dyn DataPlaneSyncPort> =
                    Arc::clone(&engine_hub) as Arc<dyn DataPlaneSyncPort>;
                let home_dir = host_env
                    .home_dir
                    .clone()
                    .unwrap_or_else(|| effective_data_dir.clone());
                if let Err(err) = runtime.start_sorbet_store_mirror().await
                    && err.kind != PortErrorKind::CapabilityUnavailable
                {
                    lody_telemetry::tracing::warn!(
                        error = %err.message,
                        "failed to start sorbet store mirror subscription"
                    );
                }
                let svc = Arc::clone(&runtime) as Arc<dyn ApplicationService>;
                #[cfg(feature = "connected")]
                let external_shutdown = Some(daemon_shutdown.clone());
                #[cfg(not(feature = "connected"))]
                let external_shutdown = None;
                let serve_res = Box::pin(serve_local_daemon_with_options(
                    &effective_data_dir,
                    &home_dir,
                    host_env.platform.namespace(),
                    env!("CARGO_PKG_VERSION"),
                    !host_env.mcp_http_disabled,
                    svc,
                    Some(data_plane),
                    remote_sync,
                    LocalDaemonOptions {
                        exit_on_stdin_eof,
                        external_shutdown,
                        ..LocalDaemonOptions::default()
                    },
                ))
                .await
                .map_err(|err| err.to_string());
                #[cfg(feature = "connected")]
                {
                    daemon_shutdown.cancel();
                    if let Err(err) = rpc_supervisor.await {
                        lody_telemetry::tracing::debug!(
                            error = %err,
                            "e2ee streams rpc supervisor join failed"
                        );
                    }
                }
                runtime.shutdown().await;
                if let Err(err) = engine_hub.suspend_storage().await {
                    lody_telemetry::tracing::warn!(
                        error = %err.message,
                        "failed to suspend engine storage during daemon shutdown"
                    );
                }
                drop(engine_hub);
                drop(runtime);
                serve_res
            });
            // Bound runtime teardown so a wedged blocking thread cannot stall process exit.
            tokio_rt.shutdown_timeout(std::time::Duration::from_secs(1));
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
                has_isolated_backend_profile,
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
                source_turn_id: None,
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
            #[cfg(feature = "connected")]
            let compose_res = compose_runtime_connected(
                &host_env,
                effective_data_dir.clone(),
                has_isolated_backend_profile,
                backend,
                StorageLeaseMode::StorageOnly,
                Arc::clone(&clock),
                Arc::clone(&ids),
            )
            .and_then(|(rt, hub, bundle)| {
                bundle.bind_and_restore_sync(&rt, hub, cloud_bridge.as_ref())?;
                Ok(rt)
            });
            #[cfg(not(feature = "connected"))]
            let compose_res = compose_runtime(
                &host_env,
                effective_data_dir.clone(),
                has_isolated_backend_profile,
                backend,
                StorageLeaseMode::StorageOnly,
                Arc::clone(&clock),
                Arc::clone(&ids),
            )
            .map(|(rt, _)| rt);
            let runtime = match compose_res {
                Ok(rt) => rt,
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

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::RemoteE2eeRpcEnvelope;
    use lody_ports::{ErrorCode, SequentialIdGenerator, VirtualClock};
    use lody_runtime::SystemClock;

    #[tokio::test]
    async fn compose_runtime_keeps_e2ee_remote_control_fail_closed() {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let data_dir = tmp.path().join("data");
        let locks_dir = tmp.path().join("locks");
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        std::fs::create_dir_all(&locks_dir).expect("create locks dir");

        let host_env = HostEnv::from_lookup(|key| match key {
            "LODY_DATA_DIR" => Some(data_dir.to_string_lossy().into_owned()),
            "LODY_LOCKS_DIR" => Some(locks_dir.to_string_lossy().into_owned()),
            "HOME" => Some(tmp.path().to_string_lossy().into_owned()),
            "USER" => Some("test-user".to_string()),
            _ => None,
        })
        .expect("construct isolated HostEnv");

        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::default());

        let (runtime, _dp) = compose_runtime(
            &host_env,
            data_dir.clone(),
            false,
            None,
            StorageLeaseMode::StorageOnly,
            Arc::clone(&clock),
            ids,
        )
        .expect("compose_runtime");

        assert!(
            !runtime.e2ee_gateway().is_remote_control_enabled(),
            "remote control must stay disabled by default until full control-plane pairing is wired"
        );

        let local_machine = build_identity_store(&host_env, &data_dir, false, clock)
            .get_or_create_machine_id()
            .expect("resolve composed machine id");
        let ws = WorkspaceId("ws-untrusted-smoke".to_string());

        let err_mismatch = runtime
            .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
                workspace_id: ws.clone(),
                machine_id: lody_ports::MachineId("wrong-machine-id".to_string()),
                request_id: "req-wrong-machine".to_string(),
                method: "machine/ping".to_string(),
                params: serde_json::json!({}),
                requester_device_id_hex: "00".repeat(32),
                e2ee_intent: None,
            })
            .await
            .expect_err("wrong machine id must fail closed");
        assert_eq!(err_mismatch.code(), ErrorCode::MachineIdMismatch);

        let err_untrusted = runtime
            .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
                workspace_id: ws.clone(),
                machine_id: local_machine.clone(),
                request_id: "req-unverified-ws".to_string(),
                method: "machine/ping".to_string(),
                params: serde_json::json!({}),
                requester_device_id_hex: "00".repeat(32),
                e2ee_intent: None,
            })
            .await
            .expect_err("unconfigured workspace must fail closed");
        assert_eq!(err_untrusted.kind(), PortErrorKind::Forbidden);
    }

    fn make_host_env(
        home: &std::path::Path,
        data_dir: Option<&std::path::Path>,
        platform: &str,
        server_url: Option<&str>,
    ) -> HostEnv {
        HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            lody_env::keys::LODY_PLATFORM => Some(platform.to_string()),
            lody_env::keys::LODY_DATA_DIR => data_dir.map(|p| p.to_string_lossy().into_owned()),
            lody_env::keys::LODY_SERVER_URL => server_url.map(ToOwned::to_owned),
            _ => None,
        })
        .expect("valid host env")
    }

    #[cfg(not(feature = "connected"))]
    #[test]
    fn local_only_build_keeps_cloud_backend_absent_without_isolating_dir() {
        let home = tempfile::tempdir().unwrap();
        let host_env = make_host_env(home.path(), None, "cloud", Some("http://127.0.0.1:45555"));
        std::fs::create_dir_all(&host_env.data_dir).unwrap();
        std::fs::write(
            host_env.data_dir.join("credentials.json"),
            r#"{"token":"tok_local_only","user":{"id":"u_1"}}"#,
        )
        .unwrap();
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let resolved = resolve_backend_composition(&host_env, &clock).expect("local resolve");
        assert_eq!(resolved.effective_data_dir, host_env.data_dir);
        assert!(!resolved.has_isolated_backend_profile);
        assert!(resolved.backend.is_none());
        assert!(resolved.remote_sync.is_none());
    }

    #[cfg(feature = "connected")]
    #[test]
    fn host_env_cloud_wires_backend_without_altering_default_dir_or_machine_identity() {
        let home = tempfile::tempdir().unwrap();
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let cloud_env = make_host_env(home.path(), None, "cloud", Some("http://127.0.0.1:45555"));
        std::fs::create_dir_all(&cloud_env.data_dir).unwrap();

        // Establish baseline default-dir identity before credentials/backend are active.
        let baseline_store =
            build_identity_store(&cloud_env, &cloud_env.data_dir, false, Arc::clone(&clock));
        let baseline_machine_id = baseline_store
            .get_or_create_machine_id()
            .expect("baseline machine id");

        std::fs::write(
            cloud_env.data_dir.join("credentials.json"),
            serde_json::json!({
                "token": "tok_cloud_env",
                "user": { "id": "u_cloud" }
            })
            .to_string(),
        )
        .unwrap();

        let resolved = resolve_backend_composition(&cloud_env, &clock).expect("cloud resolve");
        assert_eq!(resolved.effective_data_dir, cloud_env.data_dir);
        assert!(
            !resolved.has_isolated_backend_profile,
            "ordinary HostEnv cloud backend must never mark has_isolated_backend_profile"
        );
        let backend = resolved
            .backend
            .as_ref()
            .expect("cloud HostEnv + credentials.json must provide BackendPort");
        assert!(resolved.remote_sync.is_some());
        assert_eq!(
            backend.profile().discovery.control_api_url,
            "http://127.0.0.1:45555"
        );

        let cloud_store = build_identity_store(
            &cloud_env,
            &resolved.effective_data_dir,
            resolved.has_isolated_backend_profile,
            Arc::clone(&clock),
        );
        let cloud_machine_id = cloud_store
            .get_or_create_machine_id()
            .expect("cloud machine id");
        assert_eq!(
            cloud_machine_id, baseline_machine_id,
            "connecting cloud backend must preserve default dir machine identity"
        );

        let (runtime, _) = compose_runtime(
            &cloud_env,
            resolved.effective_data_dir,
            resolved.has_isolated_backend_profile,
            resolved.backend,
            StorageLeaseMode::StorageOnly,
            Arc::clone(&clock),
            Arc::new(SystemIdGenerator::new()),
        )
        .expect("compose runtime with HostEnv cloud backend");
        assert!(runtime.is_connected_composition());
        drop(runtime);
    }

    #[cfg(feature = "connected")]
    #[test]
    fn persisted_self_hosted_profile_overrides_host_env_and_preserves_local_offline_default() {
        let home = tempfile::tempdir().unwrap();
        let data_root = tempfile::tempdir().unwrap();
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());

        // Offline/local platform stays disconnected even with credentials.json present.
        std::fs::write(
            data_root.path().join("credentials.json"),
            serde_json::json!({
                "token": "tok_ignored_local",
                "user": { "id": "u_local" }
            })
            .to_string(),
        )
        .unwrap();
        let local_env = make_host_env(
            home.path(),
            Some(data_root.path()),
            "local",
            Some("http://127.0.0.1:45555"),
        );
        let local_resolved =
            resolve_backend_composition(&local_env, &clock).expect("local resolve");
        assert!(!local_resolved.has_isolated_backend_profile);
        assert!(local_resolved.backend.is_none());
        assert!(local_resolved.remote_sync.is_none());

        // Persisted self-hosted ServerProfile wins over HostEnv cloud, keeps isolated scoped dir,
        // routes both backend and sync bridge to profile endpoints (never canonical cloud), and
        // rejects conflicting HostEnv URLs.
        let self_hosted_doc = r#"{
            "schemaVersion": 1,
            "instanceId": "inst-selfhosted",
            "controlApiUrl": "http://127.0.0.1:46666",
            "authIssuerUrl": "http://127.0.0.1:46666",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        }"#;
        let profile = lody_backend::ServerProfile::from_discovery_json(
            "http://127.0.0.1:46666",
            self_hosted_doc,
            lody_ports::BackendNetworkPolicy::default(),
        )
        .expect("self-hosted profile");
        lody_backend::save_server_profile(data_root.path(), &profile).expect("save profile");
        let scoped_dir = profile.scoped_data_dir(data_root.path());
        std::fs::create_dir_all(&scoped_dir).unwrap();
        std::fs::write(
            scoped_dir.join("credentials.json"),
            serde_json::json!({
                "token": "tok_selfhost_scoped",
                "user": { "id": "u_selfhost" }
            })
            .to_string(),
        )
        .unwrap();

        // Opus reproduction: cloud platform with NO LODY_SERVER_URL and credentials only in scoped dir.
        let cloud_no_url = make_host_env(home.path(), Some(data_root.path()), "cloud", None);
        let (resolved, bridge_opt) =
            resolve_connected_composition(&cloud_no_url, &clock).expect("selfhost resolves");
        assert_eq!(resolved.effective_data_dir, scoped_dir);
        assert!(resolved.has_isolated_backend_profile);
        let backend = resolved.backend.expect("persisted profile backend");
        assert_eq!(backend.profile().server_origin, "http://127.0.0.1:46666");
        assert!(resolved.remote_sync.is_some());
        let bridge = bridge_opt.expect("selfhost sync bridge must be constructed");
        assert_eq!(bridge.api_base_url(), "http://127.0.0.1:46666");
        assert_eq!(bridge.convex_base_url(), "http://127.0.0.1:46666");
        assert_eq!(bridge.auth_base_url(), "http://127.0.0.1:46666");
        assert_ne!(
            bridge.api_base_url(),
            lody_ports::CANONICAL_LODY_CLOUD_ORIGIN
        );
        assert!(!bridge.api_base_url().contains("lody.ai"));
        assert!(!bridge.convex_base_url().contains("lody.ai"));
        assert!(!bridge.auth_base_url().contains("lody.ai"));

        // Local platform keeps sync bridge disabled while still loading explicit self-hosted backend.
        let local_selfhost = make_host_env(home.path(), Some(data_root.path()), "local", None);
        let (local_selfhost_resolved, local_bridge) =
            resolve_connected_composition(&local_selfhost, &clock).expect("local selfhost");
        assert!(local_selfhost_resolved.has_isolated_backend_profile);
        assert!(local_selfhost_resolved.backend.is_some());
        assert!(local_selfhost_resolved.remote_sync.is_none());
        assert!(local_bridge.is_none());

        // Conflicting HostEnv endpoint override must fail instead of connecting to wrong backend.
        let cloud_conflict = make_host_env(
            home.path(),
            Some(data_root.path()),
            "cloud",
            Some("http://127.0.0.1:45555"),
        );
        let conflict_err = match resolve_connected_composition(&cloud_conflict, &clock) {
            Ok(_) => panic!("conflicting LODY_SERVER_URL must be rejected"),
            Err(err) => err,
        };
        assert_eq!(conflict_err.kind, PortErrorKind::Conflict);
    }

    #[cfg(feature = "connected")]
    #[test]
    fn official_cloud_discovery_sample_with_desktop_default_urls_starts_unisolated() {
        let home = tempfile::tempdir().unwrap();
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let cloud_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.path().to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            lody_env::keys::LODY_PLATFORM => Some("cloud".to_string()),
            lody_env::keys::LODY_SERVER_URL => Some("https://api.lody.ai".to_string()),
            lody_env::keys::LODY_AUTH_URL => Some("https://api.lody.ai".to_string()),
            lody_env::keys::LODY_AUTH_SITE_URL => Some("https://lody.ai".to_string()),
            _ => None,
        })
        .expect("valid official cloud host env");

        // Matches official cloud ServerProfile sample from app_server_e2e / profile tests.
        let official_doc = r#"{
            "schemaVersion": 1,
            "instanceId": "lody-cloud",
            "controlApiUrl": "https://api.lody.ai/api",
            "authIssuerUrl": "https://lody.ai",
            "siteOrigin": "https://lody.ai",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        }"#;
        let profile = lody_backend::ServerProfile::from_discovery_json(
            "https://api.lody.ai",
            official_doc,
            lody_ports::BackendNetworkPolicy::default(),
        )
        .expect("official cloud profile");
        assert!(profile.server_id.is_official_cloud());

        std::fs::create_dir_all(&cloud_env.data_dir).unwrap();
        lody_backend::save_server_profile(&cloud_env.data_dir, &profile)
            .expect("save official cloud profile");
        std::fs::write(
            cloud_env.data_dir.join("credentials.json"),
            serde_json::json!({
                "token": "tok_official_synthetic",
                "user": { "id": "u_official" }
            })
            .to_string(),
        )
        .unwrap();

        let (resolved, bridge_opt) =
            resolve_connected_composition(&cloud_env, &clock).expect("official cloud composes");
        assert_eq!(resolved.effective_data_dir, cloud_env.data_dir);
        assert!(!resolved.has_isolated_backend_profile);
        let backend = resolved.backend.expect("official backend");
        assert_eq!(backend.profile().server_origin, "https://api.lody.ai");
        let bridge = bridge_opt.expect("official sync bridge");
        assert_eq!(bridge.api_base_url(), "https://api.lody.ai");
        assert_eq!(bridge.convex_base_url(), "https://api.lody.ai/api");
        assert_eq!(bridge.auth_base_url(), "https://lody.ai");

        let (runtime, _) = compose_runtime(
            &cloud_env,
            resolved.effective_data_dir,
            resolved.has_isolated_backend_profile,
            Some(backend),
            StorageLeaseMode::StorageOnly,
            Arc::clone(&clock),
            Arc::new(SystemIdGenerator::new()),
        )
        .expect("compose runtime with official cloud profile and desktop default URLs");
        assert!(runtime.is_connected_composition());
        drop(runtime);
    }
}
