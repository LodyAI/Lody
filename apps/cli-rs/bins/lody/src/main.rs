#![forbid(unsafe_code)]

#[cfg(feature = "connected")]
mod startup_auth_recovery;

use lody::doctor;
#[cfg(all(feature = "connected", test))]
use lody::env_ca_bundle_path_from_lookup;
#[cfg(feature = "connected")]
use lody::{e2ee_wiring, env_ca_bundle_path};

use lody_app::ApplicationService;
#[cfg(feature = "connected")]
use lody_client::room_sync::OwnedEngineRooms;
use lody_entry::host_lease::{
    HostEndpoint, HostLease, HostMode, HostRecord, inspect_host, occupied_by,
};
#[cfg(feature = "connected")]
use lody_entry::{AuthCredentialSource, resolve_auth_credential_source};
use lody_entry::{
    DaemonHostConfig, DaemonStart, DispatchPlan, LocalDaemonOptions, McpRequestContext,
    OneShotAction, execute_offline_oneshot_with_data_dir, format_restore_machine_id_error,
    format_restore_machine_id_output, parse_cli_args, probe_live_daemon,
    run_daemon_runner_foreground, run_mcp_stdio_bridge, serve_local_daemon, start_daemon_detached,
    stop_running_daemon, try_execute_via_live_daemon,
};
use lody_env::{HostEnv, McpStdioEnv};
use lody_ports::{
    BackendPort, ClockPort, DataPlaneSyncPort, IdGeneratorPort, MachineIdentityPort, PortError,
    PortErrorKind, PortResult, SessionId, StorageLeaseMode, WorkspaceId,
};
use lody_runtime::{DaemonRuntime, SystemClock, SystemIdGenerator};
use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
#[cfg(feature = "connected")]
use loro_repo_client::ClientOptions;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

#[cfg(feature = "connected")]
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct LoginNetworkOverrides {
    https_proxy: Option<String>,
    no_proxy: Vec<String>,
    custom_ca_bundle_path: Option<String>,
}

#[cfg(feature = "connected")]
fn normalize_non_empty(value: Option<String>) -> Option<String> {
    value.and_then(|raw| {
        let trimmed = raw.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

#[cfg(feature = "connected")]
fn push_no_proxy_csv(target: &mut Vec<String>, csv: &str) {
    for part in csv.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty()
            || target
                .iter()
                .any(|existing| existing.eq_ignore_ascii_case(trimmed))
        {
            continue;
        }
        target.push(trimmed.to_string());
    }
}

#[cfg(feature = "connected")]
fn merge_no_proxy_lists(primary: &[String], secondary: &[String]) -> Vec<String> {
    let mut merged = Vec::with_capacity(primary.len() + secondary.len());
    for item in primary.iter().chain(secondary.iter()) {
        push_no_proxy_csv(&mut merged, item);
    }
    merged
}

#[cfg(feature = "connected")]
fn parse_flag_value(
    args: &[String],
    idx: &mut usize,
    flag: &str,
) -> Result<Option<String>, String> {
    let arg = &args[*idx];
    if let Some(rest) = arg.strip_prefix(&format!("{flag}=")) {
        let trimmed = rest.trim();
        if trimmed.is_empty() {
            return Err(format!("{flag} requires a non-empty value"));
        }
        return Ok(Some(trimmed.to_string()));
    }
    if arg == flag {
        let Some(next) = args.get(*idx + 1) else {
            return Err(format!("{flag} requires a value"));
        };
        let trimmed = next.trim();
        if trimmed.is_empty() {
            return Err(format!("{flag} requires a non-empty value"));
        }
        *idx += 1;
        return Ok(Some(trimmed.to_string()));
    }
    Ok(None)
}

#[cfg(feature = "connected")]
fn extract_login_network_flags(
    args: &[String],
) -> Result<(LoginNetworkOverrides, Vec<String>), String> {
    if args.first().map(String::as_str) != Some("login") {
        return Ok((LoginNetworkOverrides::default(), args.to_vec()));
    }
    let mut overrides = LoginNetworkOverrides::default();
    let mut remaining = Vec::with_capacity(args.len());
    remaining.push(args[0].clone());
    let mut idx = 1;
    while idx < args.len() {
        let arg = &args[idx];
        if arg == "--" {
            remaining.extend_from_slice(&args[idx..]);
            break;
        }
        if let Some(proxy) = parse_flag_value(args, &mut idx, "--https-proxy")?
            .or(parse_flag_value(args, &mut idx, "--proxy")?)
        {
            overrides.https_proxy = Some(proxy);
            idx += 1;
            continue;
        }
        if let Some(no_proxy) = parse_flag_value(args, &mut idx, "--no-proxy")? {
            push_no_proxy_csv(&mut overrides.no_proxy, &no_proxy);
            idx += 1;
            continue;
        }
        if let Some(ca) = parse_flag_value(args, &mut idx, "--ca-bundle")?.or(parse_flag_value(
            args,
            &mut idx,
            "--custom-ca-bundle-path",
        )?) {
            overrides.custom_ca_bundle_path = Some(ca);
            idx += 1;
            continue;
        }
        remaining.push(arg.clone());
        idx += 1;
    }
    Ok((overrides, remaining))
}

#[cfg(feature = "connected")]
fn resolve_login_network_policies(
    host_env: &HostEnv,
    overrides: &LoginNetworkOverrides,
    env_ca: Option<PathBuf>,
) -> (
    lody_ports::BackendNetworkPolicy,
    lody_ports::BackendNetworkPolicy,
) {
    let explicit_proxy = normalize_non_empty(overrides.https_proxy.clone());
    let env_proxy = normalize_non_empty(host_env.https_proxy.clone());
    let ca_bundle = normalize_non_empty(overrides.custom_ca_bundle_path.clone())
        .map(PathBuf::from)
        .or(env_ca);

    let discovery_network = lody_ports::BackendNetworkPolicy {
        custom_ca_bundle_path: ca_bundle.clone(),
        https_proxy: explicit_proxy.clone().or(env_proxy),
        no_proxy: merge_no_proxy_lists(&overrides.no_proxy, &host_env.no_proxy),
        connect_timeout_ms: Some(10_000),
    };
    let persisted_network = lody_ports::BackendNetworkPolicy {
        custom_ca_bundle_path: ca_bundle,
        https_proxy: explicit_proxy,
        no_proxy: overrides.no_proxy.clone(),
        connect_timeout_ms: Some(10_000),
    };
    (discovery_network, persisted_network)
}

#[cfg(all(feature = "connected", test))]
fn execute_login_with_network_and_ca(
    host_env: &HostEnv,
    server: &str,
    overrides: &LoginNetworkOverrides,
    env_ca: Option<PathBuf>,
) -> PortResult<lody_backend::ServerProfile> {
    let (discovery_network, persisted_network) =
        resolve_login_network_policies(host_env, overrides, env_ca);
    let mut profile = lody_backend::discover_server_profile_blocking(server, discovery_network)?;
    profile.network = persisted_network;
    lody_backend::save_server_profile(&host_env.data_dir, &profile)?;
    Ok(profile)
}

#[cfg(feature = "connected")]
fn execute_login_command(
    host_env: &HostEnv,
    server: Option<&str>,
    auth: Option<&AuthCredentialSource>,
    machine_name: Option<&str>,
    overrides: &LoginNetworkOverrides,
    clock: &Arc<dyn ClockPort>,
) -> PortResult<serde_json::Value> {
    let env_ca = env_ca_bundle_path(host_env);
    let (discovery_network, persisted_network) =
        resolve_login_network_policies(host_env, overrides, env_ca);
    let cloud_env = cloud_env_from_host(host_env);

    let resolved_auth = auth.map(resolve_auth_credential_source).transpose()?;
    let endpoints = lody_backend::resolve_cloud_auth_endpoints(
        &host_env.data_dir,
        &cloud_env,
        server,
        discovery_network,
        persisted_network,
    )?;

    if let Some(credential) = resolved_auth.as_deref() {
        let machine_id = build_identity_store(
            host_env,
            &endpoints.effective_data_dir,
            endpoints.has_isolated_backend_profile,
            Arc::clone(clock),
        )
        .get_or_create_machine_id()?;
        let effective_machine_name = machine_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| lody_entry::resolve_local_machine_name(&machine_id.0));
        let outcome = lody_backend::login_with_credential_blocking(
            &endpoints,
            credential,
            &machine_id.0,
            &effective_machine_name,
            clock.as_ref(),
        )?;
        let notified_daemon =
            lody_entry::notify_live_daemon_cloud_recheck(&endpoints.effective_data_dir);
        return Ok(serde_json::json!({
            "ok": true,
            "mode": "auth",
            "authMethod": outcome.auth_method,
            "userId": outcome.user_id,
            "email": outcome.email,
            "name": outcome.name,
            "machineId": outcome.machine_id,
            "machineName": outcome.machine_name,
            "serverId": outcome.server_profile.as_ref().map(|p| p.server_id.0.clone()),
            "origin": outcome.server_profile.as_ref().map(|p| p.server_origin.clone()),
            "dataDir": outcome.effective_data_dir,
            "notifiedLiveDaemon": notified_daemon,
        }));
    }

    if let Some(profile) = endpoints
        .server_profile
        .as_ref()
        .filter(|_| server.is_some())
    {
        return Ok(serde_json::json!({
            "ok": true,
            "mode": "server_profile",
            "serverId": profile.server_id.0,
            "origin": profile.server_origin,
            "dataDir": profile.scoped_data_dir(&host_env.data_dir),
        }));
    }

    if let Some(creds) =
        lody_backend::cloud_config::read_cloud_credentials(&endpoints.effective_data_dir)
    {
        return match lody_backend::validate_cli_token_blocking(&endpoints, &creds.token) {
            lody_backend::ValidateCliTokenOutcome::Valid { user_id, user } => {
                Ok(serde_json::json!({
                    "ok": true,
                    "mode": "already_logged_in",
                    "userId": user_id,
                    "email": user.email,
                    "name": user.name,
                    "dataDir": endpoints.effective_data_dir,
                }))
            }
            lody_backend::ValidateCliTokenOutcome::Invalid { reason } => Err(PortError::new(
                PortErrorKind::Unauthorized,
                format!(
                    "Stored credentials were rejected ({reason}). Re-authorize with `lody login --auth <credential>`."
                ),
            )),
            lody_backend::ValidateCliTokenOutcome::Unreachable { error_code, reason } => {
                Err(PortError::with_code(
                    error_code,
                    format!("Cannot reach Lody backend to verify existing credentials ({reason})."),
                ))
            }
        };
    }

    Err(PortError::new(
        PortErrorKind::Unauthorized,
        "Not logged in. Pass `--auth <api-key-or-lody_pair-token>` or `--server <url>`.",
    ))
}

#[cfg(feature = "connected")]
fn authenticate_startup_flag(
    host_env: &HostEnv,
    auth_source: &AuthCredentialSource,
    machine_name: Option<&str>,
    clock: &Arc<dyn ClockPort>,
) -> PortResult<()> {
    let credential = resolve_auth_credential_source(auth_source)?;
    let cloud_env = cloud_env_from_host(host_env);
    let net = lody_ports::BackendNetworkPolicy {
        custom_ca_bundle_path: env_ca_bundle_path(host_env),
        https_proxy: cloud_env.https_proxy.clone(),
        no_proxy: cloud_env.no_proxy.clone(),
        connect_timeout_ms: Some(10_000),
    };
    let endpoints = lody_backend::resolve_cloud_auth_endpoints(
        &host_env.data_dir,
        &cloud_env,
        None,
        net.clone(),
        net,
    )?;
    let machine_id = build_identity_store(
        host_env,
        &endpoints.effective_data_dir,
        endpoints.has_isolated_backend_profile,
        Arc::clone(clock),
    )
    .get_or_create_machine_id()?;
    let effective_machine_name = machine_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| lody_entry::resolve_local_machine_name(&machine_id.0));
    lody_backend::login_with_credential_blocking(
        &endpoints,
        &credential,
        &machine_id.0,
        &effective_machine_name,
        clock.as_ref(),
    )?;
    lody_entry::notify_live_daemon_cloud_recheck(&endpoints.effective_data_dir);
    Ok(())
}

/// Mints `credentials.json` from `LODY_ELECTRON_SESSION_TOKEN` on a fresh desktop login so the
/// daemon composes `CloudCoordinator` instead of starting local-only (TS `completeBootstrapLogin`).
#[cfg(feature = "connected")]
fn bootstrap_electron_session(
    host_env: &HostEnv,
    session_token: &str,
    clock: &Arc<dyn ClockPort>,
) -> PortResult<()> {
    let cloud_env = cloud_env_from_host(host_env);
    if !cloud_env.is_cloud_platform {
        return Ok(());
    }
    let net = lody_ports::BackendNetworkPolicy {
        custom_ca_bundle_path: env_ca_bundle_path(host_env),
        https_proxy: cloud_env.https_proxy.clone(),
        no_proxy: cloud_env.no_proxy.clone(),
        connect_timeout_ms: Some(10_000),
    };
    let endpoints = lody_backend::resolve_cloud_auth_endpoints(
        &host_env.data_dir,
        &cloud_env,
        None,
        net.clone(),
        net,
    )?;
    if lody_backend::read_cloud_credentials(&endpoints.effective_data_dir).is_some() {
        return Ok(());
    }
    let machine_id = build_identity_store(
        host_env,
        &endpoints.effective_data_dir,
        endpoints.has_isolated_backend_profile,
        Arc::clone(clock),
    )
    .get_or_create_machine_id()?;
    let machine_name = lody_entry::resolve_local_machine_name(&machine_id.0);
    lody_backend::bootstrap_credentials_from_electron_session_blocking(
        &endpoints,
        session_token,
        &machine_id.0,
        &machine_name,
        clock.as_ref(),
    )?;
    Ok(())
}

#[cfg(feature = "connected")]
fn run_daemon_start_preflight(host_env: &HostEnv) -> Result<(), String> {
    let cloud_env = cloud_env_from_host(host_env);
    if !cloud_env.is_cloud_platform {
        return Ok(());
    }
    let net = lody_ports::BackendNetworkPolicy {
        custom_ca_bundle_path: env_ca_bundle_path(host_env),
        https_proxy: cloud_env.https_proxy.clone(),
        no_proxy: cloud_env.no_proxy.clone(),
        connect_timeout_ms: Some(3_000),
    };
    let endpoints = lody_backend::resolve_cloud_auth_endpoints(
        &host_env.data_dir,
        &cloud_env,
        None,
        net.clone(),
        net,
    )
    .map_err(|e| e.message)?;
    match lody_backend::check_daemon_start_auth_preflight(&endpoints) {
        lody_backend::DaemonStartAuthPreflight::Proceed { .. } => Ok(()),
        lody_backend::DaemonStartAuthPreflight::DegradedUnreachable { message, .. } => {
            eprintln!("Warning: {message}");
            Ok(())
        }
        lody_backend::DaemonStartAuthPreflight::Rejected { message, .. } => Err(message),
    }
}

#[cfg(not(feature = "connected"))]
#[derive(Debug, Default)]
struct LoginNetworkOverrides;

#[cfg(not(feature = "connected"))]
fn extract_login_network_flags(
    args: &[String],
) -> Result<(LoginNetworkOverrides, Vec<String>), String> {
    Ok((LoginNetworkOverrides, args.to_vec()))
}

#[cfg(feature = "connected")]
fn load_server_backend_for_profile(
    base_data_dir: &std::path::Path,
    profile: &lody_backend::ServerProfile,
    clock: Arc<dyn ClockPort>,
) -> Option<Arc<dyn BackendPort>> {
    let bearer_token = lody_backend::load_server_bearer_token(base_data_dir, profile);
    let control = lody_backend::ConvexControlBackend::from_profile(
        profile.clone(),
        bearer_token.clone(),
        clock,
    )
    .ok()?;
    let mut adapter = lody_backend::ControlBackendPortAdapter::new(Arc::new(control));
    if let Ok(uploader) = lody_backend::CloudAttachmentClient::from_profile(profile, bearer_token) {
        adapter = adapter.with_cloud_attachments(Arc::new(uploader));
    }
    Some(Arc::new(adapter))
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
}

/// Checks (locally, with no network call) whether an Electron-managed daemon is missing
/// both `credentials.json` and `LODY_ELECTRON_SESSION_TOKEN` at startup, exiting `44` so
/// Electron can prepare a fresh session and retry.
#[cfg(feature = "connected")]
fn check_missing_electron_credentials_local(host_env: &HostEnv) -> Option<ExitCode> {
    if !startup_auth_recovery::is_electron_managed_host(host_env)
        || lody_env::electron_session_token().is_some()
    {
        return None;
    }
    let cloud_env = cloud_env_from_host(host_env);
    if !cloud_env.is_cloud_platform {
        return None;
    }
    let net = lody_ports::BackendNetworkPolicy {
        custom_ca_bundle_path: env_ca_bundle_path(host_env),
        https_proxy: cloud_env.https_proxy.clone(),
        no_proxy: cloud_env.no_proxy.clone(),
        connect_timeout_ms: Some(10_000),
    };
    let Ok(endpoints) = lody_backend::resolve_cloud_auth_endpoints(
        &host_env.data_dir,
        &cloud_env,
        None,
        net.clone(),
        net,
    ) else {
        return None;
    };
    if lody_backend::read_cloud_credentials(&endpoints.effective_data_dir).is_none() {
        eprintln!(
            "Electron session is not ready yet (no CLI credentials and no desktop session token). Exiting so the desktop app can retry."
        );
        return Some(ExitCode::from(
            lody_backend::CLI_EXIT_CODE_RETRYABLE_STARTUP as u8,
        ));
    }
    None
}

#[cfg(feature = "connected")]
fn resolve_connected_composition(
    host_env: &HostEnv,
    clock: &Arc<dyn ClockPort>,
) -> PortResult<(
    ResolvedBackendComposition,
    Option<Arc<lody_backend::CloudSyncBridge>>,
)> {
    let mut cloud_env = cloud_env_from_host(host_env);
    if let Some(mut profile) = lody_backend::load_server_profile(&host_env.data_dir)? {
        // A self-hosted server syncs whichever build of `lody` is paired with it.
        cloud_env.is_cloud_platform |= profile.supports(lody_ports::PlatformCapability::CloudSync);
        profile.network.https_proxy = normalize_non_empty(profile.network.https_proxy.take())
            .or_else(|| normalize_non_empty(cloud_env.https_proxy.clone()));
        profile.network.no_proxy =
            merge_no_proxy_lists(&profile.network.no_proxy, &cloud_env.no_proxy);
        if profile
            .network
            .custom_ca_bundle_path
            .as_ref()
            .is_none_or(|p| p.as_os_str().is_empty())
        {
            profile.network.custom_ca_bundle_path = env_ca_bundle_path(host_env);
        }
        let effective_data_dir = profile.scoped_data_dir(&host_env.data_dir);
        let has_isolated_backend_profile = !profile.server_id.is_official_cloud();
        let bridge = lody_backend::CloudSyncBridge::from_profile_and_env(
            &profile,
            &cloud_env,
            &effective_data_dir,
        )?;
        let backend = match &bridge {
            Some(b) => {
                let mut port = b.backend_port(Arc::clone(clock))?;
                if let Ok(uploader) = b.attachment_client() {
                    port = lody_backend::attach_cloud_uploader(port, Arc::new(uploader));
                }
                Some(port)
            }
            None => {
                load_server_backend_for_profile(&host_env.data_dir, &profile, Arc::clone(clock))
            }
        };
        return Ok((
            ResolvedBackendComposition {
                effective_data_dir,
                has_isolated_backend_profile,
                backend,
            },
            bridge,
        ));
    }

    let bridge = lody_backend::CloudSyncBridge::from_env_with_ca(
        cloud_env.clone(),
        &host_env.data_dir,
        env_ca_bundle_path(host_env),
    );
    let backend = bridge
        .as_ref()
        .and_then(|b| match b.backend_port(Arc::clone(clock)) {
            Ok(mut port) => {
                if let Ok(uploader) = b.attachment_client() {
                    port = lody_backend::attach_cloud_uploader(port, Arc::new(uploader));
                }
                Some(port)
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err.message,
                    "failed to initialize cloud backend port from HostEnv"
                );
                None
            }
        });
    Ok((
        ResolvedBackendComposition {
            effective_data_dir: host_env.data_dir.clone(),
            has_isolated_backend_profile: false,
            backend,
        },
        bridge,
    ))
}

#[cfg(feature = "connected")]
fn is_device_only_plan(plan: Option<&DispatchPlan>) -> bool {
    matches!(
        plan,
        Some(
            DispatchPlan::StartDaemonBackground {
                paired_workspace: Some(_),
                ..
            } | DispatchPlan::RunDaemonForeground {
                paired_workspace: Some(_),
                ..
            } | DispatchPlan::RunDaemonRunner { .. }
                | DispatchPlan::OneShot(OneShotAction::Pair(_))
        )
    )
}

#[cfg(feature = "connected")]
fn resolve_backend_with_bridge(
    host_env: &HostEnv,
    device_only: bool,
    clock: &Arc<dyn ClockPort>,
) -> PortResult<(
    ResolvedBackendComposition,
    Option<Arc<lody_backend::CloudSyncBridge>>,
)> {
    if device_only {
        let profile = lody_backend::load_server_profile(&host_env.data_dir)?;
        return Ok((
            ResolvedBackendComposition {
                effective_data_dir: profile
                    .as_ref()
                    .map(|p| p.scoped_data_dir(&host_env.data_dir))
                    .unwrap_or_else(|| host_env.data_dir.clone()),
                has_isolated_backend_profile: profile
                    .is_some_and(|p| !p.server_id.is_official_cloud()),
                backend: None,
            },
            None,
        ));
    }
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
    device_only: bool,
    host_env: &HostEnv,
    effective_data_dir: PathBuf,
    has_isolated_backend_profile: bool,
    backend: Option<Arc<dyn BackendPort>>,
    lease_mode: StorageLeaseMode,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
    pair_profile: Option<lody_backend::ServerProfile>,
) -> PortResult<(
    Arc<DaemonRuntime>,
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
    let bundle = if let Some(profile) = pair_profile {
        e2ee_wiring::WiredE2eeBundle::prepare_with_profile_and_token(
            host_env,
            &effective_data_dir,
            machine_id.0,
            profile,
            None,
            Arc::clone(&clock),
        )
    } else if device_only {
        e2ee_wiring::WiredE2eeBundle::prepare_paired(
            host_env,
            &effective_data_dir,
            machine_id.0,
            Arc::clone(&clock),
        )
    } else {
        e2ee_wiring::WiredE2eeBundle::prepare(
            host_env,
            &effective_data_dir,
            machine_id.0,
            Arc::clone(&clock),
        )
    }?;
    let mut cfg = DaemonHostConfig::new(effective_data_dir, clock, ids);
    cfg.has_isolated_backend_profile = has_isolated_backend_profile;
    cfg.host_env = Some(host_env.clone());
    cfg.backend = backend;
    cfg.storage_lease_mode = lease_mode;
    cfg.enable_mcp_stdio_mount = true;
    cfg.launch_mode = Some("daemon".to_string());
    lody_agent::login_shell_env::warmup_login_shell_env(
        lody_env::process_env_map(),
        Arc::clone(&cfg.clock),
    );

    let host = lody_entry::open_standard_daemon_host!(
        config: cfg,
        in_memory_hub: None,
        sorbet_control: None,
        e2ee_trust: Some(Arc::clone(&bundle.trust)),
        e2ee_remote_control_enabled: true,
    )?;
    let (_machine_id, runtime, _service, engine_hub) = host.into_parts();
    Ok((runtime, engine_hub, bundle))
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
) -> PortResult<(Arc<DaemonRuntime>, Arc<lody_engine::LoroEngineHub>)> {
    let mut cfg = DaemonHostConfig::new(effective_data_dir, clock, ids);
    cfg.has_isolated_backend_profile = has_isolated_backend_profile;
    cfg.host_env = Some(host_env.clone());
    cfg.backend = backend;
    cfg.storage_lease_mode = lease_mode;
    cfg.enable_mcp_stdio_mount = true;
    cfg.launch_mode = Some("daemon".to_string());
    lody_agent::login_shell_env::warmup_login_shell_env(
        lody_env::process_env_map(),
        Arc::clone(&cfg.clock),
    );

    let host = lody_entry::open_standard_daemon_host!(
        config: cfg,
        in_memory_hub: None,
        sorbet_control: None,
        e2ee_trust: None,
        e2ee_remote_control_enabled: false,
    )?;
    let (_machine_id, runtime, _service, engine_hub) = host.into_parts();
    Ok((runtime, engine_hub))
}

/// Validates a stored cloud credential before a background start, unless the caller supplied a
/// credential or skipped the check, so a rejected login surfaces as a start failure instead of a
/// daemon that cannot connect.
#[cfg(feature = "connected")]
fn preflight_background_start(
    host_env: &HostEnv,
    skip_auth_check: bool,
    credential_supplied: bool,
) -> Result<(), String> {
    if skip_auth_check || credential_supplied {
        return Ok(());
    }
    run_daemon_start_preflight(host_env)
}

/// Local-only builds link no cloud backend, so there is no credential to validate.
#[cfg(not(feature = "connected"))]
fn preflight_background_start(_: &HostEnv, _: bool, _: bool) -> Result<(), String> {
    Ok(())
}

/// Starts the background daemon the way `lody daemon start` does.
fn start_background_daemon(
    host_env: &HostEnv,
    data_dir: &Path,
    clock: &dyn ClockPort,
    skip_auth_check: bool,
    credential_supplied: bool,
    paired_workspace: Option<&str>,
) -> Result<(), String> {
    preflight_background_start(
        host_env,
        skip_auth_check || paired_workspace.is_some(),
        credential_supplied,
    )?;
    // A TypeScript or desktop Host makes the runner refuse; say so now instead of timing out.
    if probe_live_daemon(data_dir).is_none()
        && let Some(holder) = resolve_host_endpoint(host_env, data_dir)
            .and_then(|endpoint| endpoint.as_ref().map_or(Ok(None), inspect_host))
            .map_err(|err| err.message)?
        && !holder.is_rust_daemon()
    {
        return Err(occupied_by(&holder).message);
    }
    start_daemon_detached(data_dir, clock, paired_workspace)
}

fn resolve_host_endpoint(host_env: &HostEnv, data_dir: &Path) -> PortResult<Option<HostEndpoint>> {
    HostEndpoint::resolve(host_env, data_dir).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Unavailable,
            format!("resolve Host endpoint: {err}"),
            err,
        )
    })
}

/// The `lody pair --start` tail: start the daemon for the workspace a pairing just recorded,
/// exactly as `lody daemon start --paired-workspace <reference>` would.
fn start_paired_daemon(
    host_env: &HostEnv,
    data_dir: &Path,
    clock: &dyn ClockPort,
    reference: Option<&str>,
) -> DaemonStart {
    let Some(reference) = reference else {
        return DaemonStart::Failed(
            "the pairing receipt has no workspace reference; start it with `lody daemon start --paired-workspace <account/workspace>`"
                .to_string(),
        );
    };
    if let Err(err) = lody_entry::resolve_paired_workspace(data_dir, reference) {
        return DaemonStart::Failed(err.message);
    }
    match start_background_daemon(host_env, data_dir, clock, false, false, Some(reference)) {
        Ok(()) => DaemonStart::Started,
        Err(message) => DaemonStart::Failed(message),
    }
}

fn daemon_version() -> &'static str {
    option_env!("LODY_BUILD_RELEASE_VERSION")
        .filter(|v| !v.is_empty())
        .unwrap_or(env!("CARGO_PKG_VERSION"))
}

/// Makes the engine's cloud sync trust the CA bundle from `LODY_CA_BUNDLE` or
/// `lody login --ca-bundle`.
///
/// The streams client reads extra roots only from the process environment, which safe Rust cannot
/// change in place, so the daemon replaces itself once (same pid) with the variable set. The
/// daemon a runner starts inherits it.
#[cfg(all(unix, feature = "connected"))]
fn relaunch_with_streams_ca(host_env: &HostEnv) -> Result<(), String> {
    use std::os::unix::process::CommandExt;

    const STREAMS_EXTRA_CA: &str = "LORO_STREAMS_EXTRA_CA_CERTS";
    if host_env
        .automation_command_env()
        .contains_key(STREAMS_EXTRA_CA)
    {
        return Ok(());
    }
    // An unreadable profile is reported where the daemon loads it.
    let Some(ca_bundle) = env_ca_bundle_path(host_env).or_else(|| {
        lody_backend::load_server_profile(&host_env.data_dir)
            .ok()
            .flatten()?
            .network
            .custom_ca_bundle_path
    }) else {
        return Ok(());
    };
    let exe = std::env::current_exe().map_err(|err| format!("resolve current_exe: {err}"))?;
    let err = std::process::Command::new(exe)
        .args(std::env::args_os().skip(1))
        .env(STREAMS_EXTRA_CA, ca_bundle)
        .exec();
    Err(format!("restart daemon with its CA bundle: {err}"))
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
    let (login_network_overrides, cli_args) = match extract_login_network_flags(&cli_args) {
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

    #[cfg_attr(not(feature = "connected"), allow(unused_mut))]
    let mut plan = if doctor_action.is_some() {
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
            println!("lody {}", daemon_version());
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
    #[cfg(all(unix, feature = "connected"))]
    if matches!(
        &plan,
        Some(DispatchPlan::RunDaemonRunner { .. } | DispatchPlan::RunDaemonForeground { .. })
    ) && let Err(err) = relaunch_with_streams_ca(&host_env)
    {
        eprintln!("{err}");
        return ExitCode::FAILURE;
    }
    lody_engine::configure_daemon_loro_memory_budget(
        host_env.loro_max_heap_mb,
        lody_runtime::machine_monitor::effective_host_memory_bytes(),
    );
    let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
    let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
    #[cfg(feature = "connected")]
    if matches!(
        &plan,
        Some(DispatchPlan::RunDaemonForeground {
            paired_workspace: None,
            ..
        })
    ) {
        let cloud_env = cloud_env_from_host(&host_env);
        if cloud_env.is_cloud_platform {
            let net = lody_ports::BackendNetworkPolicy {
                custom_ca_bundle_path: env_ca_bundle_path(&host_env),
                https_proxy: cloud_env.https_proxy.clone(),
                no_proxy: cloud_env.no_proxy.clone(),
                connect_timeout_ms: Some(10_000),
            };
            if let Ok(endpoints) = lody_backend::resolve_cloud_auth_endpoints(
                &host_env.data_dir,
                &cloud_env,
                None,
                net.clone(),
                net,
            ) {
                match lody_backend::apply_pending_machine_identity_restore(
                    &endpoints.effective_data_dir,
                    Some(&endpoints.site_url),
                    &endpoints.network,
                    false,
                ) {
                    Ok(Some(restored_id)) => {
                        if let Err(err) = build_identity_store(
                            &host_env,
                            &endpoints.effective_data_dir,
                            endpoints.has_isolated_backend_profile,
                            Arc::clone(&clock),
                        )
                        .persist_machine_id(&lody_ports::MachineId(restored_id), true)
                        {
                            eprintln!(
                                "warning: restored machine-id anchor refresh failed: {}",
                                err.message
                            );
                        }
                    }
                    Ok(None) => {}
                    Err(err) => {
                        eprintln!(
                            "Machine identity restore could not finish. Its intent and available recovery files are retained; inspect this error before changing credentials. {err}"
                        );
                        return ExitCode::from(err.startup_exit_code() as u8);
                    }
                }
            }
        }
    }
    #[cfg(feature = "connected")]
    if let Some(
        DispatchPlan::StartDaemonBackground {
            auth: Some(credential),
            machine_name,
            ..
        }
        | DispatchPlan::RunDaemonForeground {
            auth: Some(credential),
            machine_name,
            ..
        },
    ) = &plan
        && let Err(err) =
            authenticate_startup_flag(&host_env, credential, machine_name.as_deref(), &clock)
    {
        eprintln!("{}", err.message);
        return ExitCode::FAILURE;
    }
    #[cfg(feature = "connected")]
    if matches!(
        &plan,
        Some(
            DispatchPlan::StartDaemonBackground {
                auth: None,
                paired_workspace: None,
                ..
            } | DispatchPlan::RunDaemonForeground {
                auth: None,
                paired_workspace: None,
                ..
            }
        )
    ) {
        if let Some(session_token) = lody_env::electron_session_token()
            && let Err(err) = bootstrap_electron_session(&host_env, &session_token, &clock)
        {
            let recovery = startup_auth_recovery::resolve_bootstrap_login_failure(
                startup_auth_recovery::is_electron_managed_host(&host_env),
                startup_auth_recovery::auth_failure_exit_code_for_host(&host_env),
            );
            eprintln!("{}: {}", recovery.reason, err.message);
            return ExitCode::from(recovery.exit_code);
        }
        if let Some(code) = check_missing_electron_credentials_local(&host_env) {
            return code;
        }
    }
    #[cfg(not(feature = "connected"))]
    if matches!(
        &plan,
        Some(
            DispatchPlan::StartDaemonBackground { auth: Some(_), .. }
                | DispatchPlan::RunDaemonForeground { auth: Some(_), .. }
        )
    ) {
        eprintln!("connected backend feature is disabled in this local-only build");
        return ExitCode::FAILURE;
    }

    #[cfg(feature = "connected")]
    let device_only = is_device_only_plan(plan.as_ref());
    #[cfg(feature = "connected")]
    let mut pair_runtime_profile: Option<lody_backend::ServerProfile> = None;
    #[cfg(feature = "connected")]
    let mut pair_profile_to_persist: Option<lody_backend::ServerProfile> = None;
    #[cfg(feature = "connected")]
    let (
        ResolvedBackendComposition {
            effective_data_dir,
            has_isolated_backend_profile,
            backend,
        },
        mut cloud_bridge,
    ) = if matches!(
        plan,
        Some(DispatchPlan::Login { .. } | DispatchPlan::Logout { .. })
    ) {
        (
            ResolvedBackendComposition {
                effective_data_dir: host_env.data_dir.clone(),
                has_isolated_backend_profile: false,
                backend: None,
            },
            None,
        )
    } else if let Some(DispatchPlan::OneShot(OneShotAction::Pair(pair_args))) = plan.as_mut() {
        let offer_token = match pair_args.resolve_offer_token() {
            Ok(token) => token,
            Err(err) => {
                eprintln!("{err}");
                return ExitCode::FAILURE;
            }
        };
        let resolved_pair =
            match lody::pair_profile::resolve_pair_profile_for_offer(&host_env, offer_token) {
                Ok(resolved) => resolved,
                Err(err) => {
                    let formatted = pair_args.format_pairing_error(&err);
                    eprintln!("{formatted}");
                    return ExitCode::FAILURE;
                }
            };
        let effective_data_dir = resolved_pair.effective_data_dir(&host_env.data_dir);
        let has_isolated_backend_profile = resolved_pair.has_isolated_backend_profile();
        pair_runtime_profile = Some(resolved_pair.runtime_profile);
        pair_profile_to_persist = resolved_pair.profile_to_persist;
        (
            ResolvedBackendComposition {
                effective_data_dir,
                has_isolated_backend_profile,
                backend: None,
            },
            None,
        )
    } else {
        match resolve_backend_with_bridge(&host_env, device_only, &clock) {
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
    } = if matches!(
        plan,
        Some(DispatchPlan::Login { .. } | DispatchPlan::Logout { .. })
    ) {
        ResolvedBackendComposition {
            effective_data_dir: host_env.data_dir.clone(),
            has_isolated_backend_profile: false,
            backend: None,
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
    if let Some(
        DispatchPlan::StartDaemonBackground {
            paired_workspace: Some(reference),
            ..
        }
        | DispatchPlan::RunDaemonForeground {
            paired_workspace: Some(reference),
            ..
        },
    ) = &plan
        && let Err(err) = lody_entry::resolve_paired_workspace(&effective_data_dir, reference)
    {
        eprintln!("{}", err.message);
        return ExitCode::FAILURE;
    }
    let is_foreground_daemon = matches!(
        plan,
        Some(DispatchPlan::RunDaemonForeground { .. } | DispatchPlan::RunDaemonRunner { .. })
    );
    let process_scope = match plan {
        Some(DispatchPlan::RunDaemonRunner { .. }) => "lody_daemon::runner",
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
        DispatchPlan::StartDaemonBackground {
            skip_auth_check: _skip_auth_check,
            auth: _auth,
            paired_workspace,
            ..
        } => {
            match start_background_daemon(
                &host_env,
                &effective_data_dir,
                clock.as_ref(),
                _skip_auth_check,
                _auth.is_some(),
                paired_workspace.as_deref(),
            ) {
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
        DispatchPlan::DaemonAutostart {
            action,
            service_path,
            json,
        } => {
            let service = match service_path {
                Some(p) => p,
                None => match std::env::current_exe() {
                    Ok(exe) => {
                        let argv0 = std::env::args_os().next().map(PathBuf::from);
                        lody_entry::daemon_autostart::resolve_autostart_program_path(
                            &effective_data_dir,
                            argv0.as_deref(),
                            &exe,
                        )
                    }
                    Err(err) => {
                        eprintln!("resolve current_exe: {err}");
                        return ExitCode::FAILURE;
                    }
                },
            };
            match lody_entry::daemon_autostart::execute_daemon_autostart_command(
                action,
                service,
                effective_data_dir.clone(),
                json,
            ) {
                Ok((out, warnings)) => {
                    println!("{out}");
                    for w in warnings {
                        eprintln!("Warning: {w}");
                    }
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    eprintln!("{err}");
                    ExitCode::FAILURE
                }
            }
        }
        DispatchPlan::RunDaemonRunner {
            paired_workspace,
            resume,
        } => {
            let paired_workspace = if resume {
                match lody_entry::runner::load_runner_state(&effective_data_dir) {
                    Ok(state) => state.and_then(|state| state.paired_workspace),
                    Err(err) => {
                        eprintln!("cannot restore daemon selection: {err}");
                        return ExitCode::FAILURE;
                    }
                }
            } else {
                paired_workspace
            };
            if let Some(reference) = paired_workspace.as_deref()
                && let Err(err) =
                    lody_entry::resolve_paired_workspace(&effective_data_dir, reference)
            {
                eprintln!("{err}");
                return ExitCode::from(2);
            }
            let current_exe = match std::env::current_exe() {
                Ok(p) => p,
                Err(err) => {
                    let msg = format!("resolve current_exe: {err}");
                    record_daemon_exit(1, Some(&msg));
                    eprintln!("{msg}");
                    return ExitCode::FAILURE;
                }
            };
            let host_endpoint = match resolve_host_endpoint(&host_env, &effective_data_dir) {
                Ok(endpoint) => endpoint,
                Err(err) => {
                    record_daemon_exit(1, Some(&err.message));
                    eprintln!("{}", err.message);
                    return ExitCode::FAILURE;
                }
            };
            match run_daemon_runner_foreground(
                &effective_data_dir,
                &current_exe,
                daemon_version(),
                clock.as_ref(),
                paired_workspace.as_deref(),
                host_endpoint.as_ref(),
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
        DispatchPlan::Login {
            server,
            auth,
            machine_name,
            json,
        } => {
            #[cfg(feature = "connected")]
            {
                match execute_login_command(
                    &host_env,
                    server.as_deref(),
                    auth.as_ref(),
                    machine_name.as_deref(),
                    &login_network_overrides,
                    &clock,
                ) {
                    Ok(payload) => {
                        if json {
                            println!("{payload}");
                        } else if payload.get("mode").and_then(|v| v.as_str())
                            == Some("server_profile")
                        {
                            println!(
                                "Configured server profile {} for {}",
                                payload["serverId"].as_str().unwrap_or("-"),
                                payload["origin"].as_str().unwrap_or("-"),
                            );
                        } else if payload.get("mode").and_then(|v| v.as_str())
                            == Some("already_logged_in")
                        {
                            println!(
                                "Already logged in (userId={})",
                                payload["userId"].as_str().unwrap_or("-"),
                            );
                        } else {
                            println!(
                                "Logged in via {} (userId={}, machineId={})",
                                payload["authMethod"].as_str().unwrap_or("auth"),
                                payload["userId"].as_str().unwrap_or("-"),
                                payload["machineId"].as_str().unwrap_or("-"),
                            );
                        }
                        ExitCode::SUCCESS
                    }
                    Err(err) => {
                        if json {
                            println!(
                                "{}",
                                serde_json::json!({ "ok": false, "error": err.message, "code": err.code.as_str() })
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
                drop((login_network_overrides, server, auth, machine_name));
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
                match lody_backend::logout_credentials(&host_env.data_dir, &effective_data_dir) {
                    Ok(outcome) => {
                        if json {
                            println!(
                                "{}",
                                serde_json::json!({
                                    "ok": true,
                                    "removed": outcome.removed(),
                                    "removedCredentials": outcome.removed_credentials,
                                    "removedServerProfile": outcome.removed_server_profile,
                                    "email": outcome.user_email,
                                })
                            );
                        } else if outcome.removed() {
                            if let Some(email) = outcome.user_email.as_deref() {
                                println!("Logging out user: {email}");
                            }
                            println!("Successfully logged out.");
                        } else {
                            println!("You are not logged in.");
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
        DispatchPlan::RunDaemonForeground {
            exit_on_stdin_eof,
            paired_workspace,
            ..
        } => {
            if probe_live_daemon(&effective_data_dir).is_some() {
                let msg = format!("a live lody daemon already owns {:?}", effective_data_dir);
                record_daemon_exit(1, Some(&msg));
                eprintln!("{msg}");
                return ExitCode::FAILURE;
            }
            // Before the workspace opens, so a refused start never touches another host's data.
            let host_lease =
                match resolve_host_endpoint(&host_env, &effective_data_dir).and_then(|endpoint| {
                    endpoint
                        .map(|endpoint| {
                            HostLease::acquire(
                                &endpoint,
                                HostRecord::current(
                                    ids.next_uuid(),
                                    HostMode::Foreground,
                                    started_at_ms,
                                ),
                                host_env.host_lease_lender().as_ref(),
                            )
                        })
                        .transpose()
                }) {
                    Ok(lease) => lease,
                    Err(err) => {
                        record_daemon_exit(1, Some(&err.message));
                        eprintln!("Cannot start: {}.", err.message);
                        return ExitCode::FAILURE;
                    }
                };
            let tokio_rt = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_stack_size(8 * 1024 * 1024)
                .build()
            {
                Ok(rt) => rt,
                Err(err) => {
                    record_daemon_exit(1, Some(&err.to_string()));
                    eprintln!("{err}");
                    return ExitCode::FAILURE;
                }
            };
            #[cfg(feature = "connected")]
            let mut pairing_unavailable = false;
            let exit_res = tokio_rt.block_on(async {
                #[cfg(feature = "connected")]
                let (runtime, engine_hub, e2ee_bundle) = match compose_runtime_connected(
                    device_only,
                    &host_env,
                    effective_data_dir.clone(),
                    has_isolated_backend_profile,
                    backend,
                    StorageLeaseMode::OnlineHost,
                    Arc::clone(&clock),
                    Arc::clone(&ids),
                    None,
                ) {
                    Ok((rt, hub, bundle)) => (rt, hub, bundle),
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
                    Ok((rt, hub)) => (rt, hub),
                    Err(err) => return Err(err.to_string()),
                };
                #[cfg(feature = "connected")]
                let selected = paired_workspace
                    .as_deref()
                    .map(|reference| {
                        lody_entry::resolve_paired_workspace(&effective_data_dir, reference)
                    })
                    .transpose()
                    .map_err(|err| format!("failed to select paired workspace: {err}"))?;
                #[cfg(feature = "connected")]
                if let Err(err) = e2ee_bundle
                    .bind_and_restore_selected(
                        &runtime,
                        Arc::clone(&engine_hub),
                        cloud_bridge.as_ref(),
                        selected
                            .as_ref()
                            .map(|ws| (ws.account_id.as_str(), ws.workspace_id.as_str())),
                    )
                    .await
                {
                    return Err(format!("failed to initialize e2ee daemon wiring: {err}"));
                }
                #[cfg(feature = "connected")]
                if let Some(ws) = selected {
                    let bridge = e2ee_bundle
                        .controller
                        .paired_sync_bridge(
                            cloud_env_from_host(&host_env),
                            &ws.account_id,
                            &ws.workspace_id,
                        )
                        .map_err(|err| {
                            pairing_unavailable = err.disposition().is_auth_revoked();
                            format!("failed to start paired machine sync: {err}. If this profile was paired with the TypeScript CLI, restart it with that CLI and the same --paired-workspace reference. Only pair again with Rust after confirming the workspace uses lody-ec. Approval replaces the old device.")
                        })?;
                    cloud_bridge = Some(bridge);
                }
                #[cfg(feature = "connected")]
                let daemon_shutdown = tokio_util::sync::CancellationToken::new();
                #[cfg(feature = "connected")]
                let remote_restart_requested = Arc::new(std::sync::atomic::AtomicBool::new(false));
                #[cfg(feature = "connected")]
                let auth_revoked_exit_code = Arc::new(std::sync::atomic::AtomicU8::new(0));
                #[cfg(feature = "connected")]
                if let Some(ref bridge) = cloud_bridge {
                    let flag = Arc::clone(&remote_restart_requested);
                    let cancel = daemon_shutdown.clone();
                    bridge.set_remote_lifecycle(
                        "daemon",
                        Some(Arc::new(move || {
                            flag.store(true, std::sync::atomic::Ordering::SeqCst);
                            cancel.cancel();
                        })),
                    );
                    let auto_svc = Arc::clone(&runtime) as Arc<dyn ApplicationService>;
                    bridge.set_remote_automation_hook(Some(
                        lody_entry::build_remote_automation_control_hook(Arc::downgrade(&auto_svc)),
                    ));
                    if paired_workspace.is_none() {
                        let exit_code_slot = Arc::clone(&auth_revoked_exit_code);
                        let cancel = daemon_shutdown.clone();
                        let creds_dir = effective_data_dir.clone();
                        let electron_managed =
                            startup_auth_recovery::is_electron_managed_host(&host_env);
                        let auth_failure_exit_code =
                            startup_auth_recovery::auth_failure_exit_code_for_host(&host_env);
                        bridge.set_auth_revoked_hook(Some(Arc::new(move |revocation| {
                            let recovery =
                                startup_auth_recovery::recover_rejected_startup_credential(
                                    &creds_dir,
                                    &revocation,
                                    false,
                                    electron_managed,
                                    auth_failure_exit_code,
                                );
                            eprintln!(
                                "CLI credential revoked ({}): {}",
                                revocation.reason(),
                                recovery.reason
                            );
                            exit_code_slot
                                .store(recovery.exit_code, std::sync::atomic::Ordering::SeqCst);
                            cancel.cancel();
                        })));
                    }
                    let usage_rt = Arc::downgrade(&runtime);
                    bridge.set_workspace_online_hook(Some(Arc::new(move |ws| {
                        if let Some(rt) = usage_rt.upgrade() {
                            rt.flush_workspace_usage(&ws);
                        }
                    })));
                    if host_env.local_supervisor_identity().is_some()
                        && lody_backend::current_rust_daemon_platform().is_some()
                    {
                        let upgrade_data_dir = effective_data_dir.clone();
                        let status_data_dir = effective_data_dir.clone();
                        let phase_data_dir = effective_data_dir.clone();
                        let phase_clock = Arc::clone(&clock);
                        lody_telemetry::ResultObserveExt::log_debug_if_err(
                            lody_entry::clear_stale_waiting_upgrade_outcome(
                                &effective_data_dir,
                                clock.now_epoch_ms().as_i64(),
                            ),
                            "daemon_upgrade.clear_stale_waiting",
                        );
                        engine_hub.set_managed_daemon_updates(true);
                        bridge.set_remote_upgrade_hook(
                            Some(Arc::new(
                                move |prep: lody_backend::PreparedManagedUpgrade| {
                                    let switch_policy = if prep.switch_policy == "immediate" {
                                        lody_entry::SwitchPolicy::Immediate
                                    } else {
                                        lody_entry::SwitchPolicy::WhenIdle
                                    };
                                    lody_entry::queue_pending_upgrade(
                                        &upgrade_data_dir,
                                        lody_entry::PendingUpgradeOp {
                                            operation_id: prep.operation_id,
                                            candidate: lody_entry::ReleaseSpec {
                                                version: prep.version,
                                                executable_path: prep.executable_path,
                                                sha256_hex: prep.sha256_hex,
                                            },
                                            switch_policy,
                                        },
                                    )
                                    .map_err(|e| e.message)
                                },
                            )),
                            Some(daemon_version().to_string()),
                        );
                        bridge.set_remote_upgrade_status_hooks(
                            Some(Arc::new(move |mid: &str, ver: &str| {
                                lody_entry::read_daemon_update_status(&status_data_dir, mid, ver)
                                    .and_then(|opt| match opt {
                                        Some(status) => serde_json::to_value(status).ok().map(Some),
                                        None => Some(None),
                                    })
                            })),
                            Some(Arc::new(
                                move |op_id: &str,
                                      phase: &str,
                                      target_ver: &str,
                                      reason: Option<String>| {
                                    let kind = if phase == "waiting" {
                                        lody_entry::UpgradeOutcomeKind::Waiting
                                    } else {
                                        lody_entry::UpgradeOutcomeKind::PreparationFailed
                                    };
                                    lody_entry::record_upgrade_wait_outcome(
                                        &phase_data_dir,
                                        op_id,
                                        kind,
                                        target_ver,
                                        reason,
                                        phase_clock.now_epoch_ms().as_i64(),
                                    )
                                    .map_err(|e| e.message)
                                },
                            )),
                        );
                    }
                }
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
                let remote_sync = cloud_bridge.as_ref().map(|bridge| {
                    let client = engine_hub
                        .engine()
                        .connect_in_process(ClientOptions::default());
                    let hub = Arc::clone(&engine_hub);
                    bridge.with_rooms(Arc::new(OwnedEngineRooms::new(client, move |ws| {
                        hub.workspace_security_mode(ws)
                    })))
                });
                #[cfg(not(feature = "connected"))]
                let remote_sync = None;
                #[cfg(feature = "connected")]
                if let Some(bridge) = cloud_bridge.as_ref() {
                    let hold = Arc::clone(runtime.tonbo_hold());
                    bridge.set_on_working_presence_heartbeat(Some(Arc::new(move || {
                        hold.mark_activity("session-working-heartbeat");
                    })));
                }
                runtime.tonbo_hold().mark_activity("daemon-start");
                runtime.start_managed_runtime_updates();
                runtime.start_sqlite_repo_maintenance(effective_data_dir.clone());
                #[cfg(feature = "connected")]
                let external_shutdown = Some(daemon_shutdown.clone());
                #[cfg(not(feature = "connected"))]
                let external_shutdown = None;
                let serve_res = Box::pin(serve_local_daemon(
                    &effective_data_dir,
                    &home_dir,
                    host_env.platform.namespace(),
                    daemon_version(),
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
                #[cfg(feature = "connected")]
                {
                    if let Some(bridge) = cloud_bridge.take() {
                        bridge.set_e2ee_provider(None);
                        bridge.set_remote_lifecycle("daemon", None);
                        bridge.set_remote_automation_hook(None);
                        bridge.set_auth_revoked_hook(None);
                        bridge.set_workspace_online_hook(None);
                        bridge.set_remote_upgrade_hook(None, None);
                        bridge.set_remote_upgrade_status_hooks(None, None);
                        drop(bridge);
                    }
                    drop(e2ee_bundle);
                }
                drop(engine_hub);
                drop(runtime);
                #[cfg(feature = "connected")]
                let auth_exit = auth_revoked_exit_code.load(std::sync::atomic::Ordering::SeqCst);
                #[cfg(not(feature = "connected"))]
                let auth_exit = 0_u8;
                #[cfg(feature = "connected")]
                let restart = remote_restart_requested.load(std::sync::atomic::Ordering::SeqCst);
                #[cfg(not(feature = "connected"))]
                let restart = false;
                serve_res.map(|()| (auth_exit, restart))
            });
            // Bound runtime teardown so a wedged blocking thread cannot stall process exit.
            tokio_rt.shutdown_timeout(std::time::Duration::from_secs(1));
            // A remote restart below starts a runner that takes the lease itself.
            drop(host_lease);
            match exit_res {
                #[cfg(feature = "connected")]
                Err(err) if pairing_unavailable => {
                    record_daemon_exit(2, Some(&err));
                    eprintln!("{err}");
                    ExitCode::from(2)
                }
                Ok((auth_exit, _)) if auth_exit != 0 => {
                    record_daemon_exit(i32::from(auth_exit), Some("auth revoked"));
                    ExitCode::from(auth_exit)
                }
                Ok((_, true)) => {
                    let supervised = host_env.local_supervisor_identity().is_some();
                    if supervised {
                        record_daemon_exit(42, Some("remote restart"));
                        ExitCode::from(42)
                    } else if let Err(err) = start_daemon_detached(
                        &effective_data_dir,
                        clock.as_ref(),
                        paired_workspace.as_deref(),
                    ) {
                        record_daemon_exit(1, Some(&format!("remote restart failed: {err}")));
                        eprintln!("remote restart failed: {err}");
                        ExitCode::FAILURE
                    } else {
                        record_daemon_exit(0, Some("remote restart respawned"));
                        ExitCode::SUCCESS
                    }
                }
                Ok((_, false)) => {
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
            if matches!(&action, OneShotAction::WorkspaceExport(args) if !args.json) {
                eprintln!("{}", lody_entry::WORKSPACE_BUNDLE_PLAINTEXT_WARNING);
            }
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
            drop(cloud_bridge.take());
            #[cfg(feature = "connected")]
            let compose_res = compose_runtime_connected(
                device_only,
                &host_env,
                effective_data_dir.clone(),
                has_isolated_backend_profile,
                backend,
                StorageLeaseMode::StorageOnly,
                Arc::clone(&clock),
                Arc::clone(&ids),
                pair_runtime_profile.take(),
            )
            .and_then(|(rt, hub, bundle)| {
                bundle.bind_and_restore_sync(&rt, hub, None)?;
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
            match action {
                OneShotAction::Pair(args) => {
                    let start_requested = args.start_requested();
                    let outcome = args.execute_outcome(runtime.as_ref());
                    // The one-shot runtime holds the storage lease the daemon must take over.
                    drop(runtime);
                    match outcome {
                        Ok(outcome) => {
                            #[cfg(feature = "connected")]
                            if let Some(profile) = pair_profile_to_persist.as_ref()
                                && let Err(err) =
                                    lody::pair_profile::persist_discovered_pair_profile(
                                        &host_env.data_dir,
                                        profile,
                                    )
                            {
                                eprintln!("{err}");
                                return ExitCode::FAILURE;
                            }
                            let daemon = if start_requested {
                                start_paired_daemon(
                                    &host_env,
                                    &effective_data_dir,
                                    clock.as_ref(),
                                    outcome.reference(),
                                )
                            } else {
                                DaemonStart::NotRequested
                            };
                            println!("{}", outcome.render(&daemon));
                            match daemon {
                                DaemonStart::Failed(message) => {
                                    eprintln!(
                                        "Pairing succeeded, but the daemon did not start: {message}"
                                    );
                                    ExitCode::FAILURE
                                }
                                DaemonStart::Started | DaemonStart::NotRequested => {
                                    ExitCode::SUCCESS
                                }
                            }
                        }
                        Err(err) => {
                            eprintln!("{err}");
                            ExitCode::FAILURE
                        }
                    }
                }
                action => match execute_offline_oneshot_with_data_dir(
                    runtime.as_ref(),
                    Some(&effective_data_dir),
                    action,
                ) {
                    Ok(out) => {
                        println!("{out}");
                        ExitCode::SUCCESS
                    }
                    Err(err) => {
                        eprintln!("{err}");
                        ExitCode::FAILURE
                    }
                },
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

        // A build without Lody Cloud still syncs with the self-hosted server it is paired with.
        let local_selfhost = make_host_env(home.path(), Some(data_root.path()), "local", None);
        let (local_selfhost_resolved, local_bridge) =
            resolve_connected_composition(&local_selfhost, &clock).expect("local selfhost");
        assert!(local_selfhost_resolved.has_isolated_backend_profile);
        assert!(local_selfhost_resolved.backend.is_some());
        let local_bridge = local_bridge.expect("sync with the paired server");
        assert_eq!(local_bridge.api_base_url(), "http://127.0.0.1:46666");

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

    #[cfg(feature = "connected")]
    #[test]
    fn login_does_not_persist_transient_env_proxy_honors_no_proxy_and_resolves_ca_bundle() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        const SYNTHETIC_CA_PEM: &str = "\
-----BEGIN CERTIFICATE-----
MIIBlzCCAT2gAwIBAgIUaNpG+mUgja51xZCx8ghWjz0GII0wCgYIKoZIzj0EAwIw
ITEfMB0GA1UEAwwWbG9keS1zeW50aGV0aWMtdGVzdC1jYTAeFw0yNjEyMTQwODMx
NTFaFw0zNjEyMTEwODMxNTFaMCExHzAdBgNVBAMMFmxvZHktc3ludGhldGljLXRl
c3QtY2EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARwuqU0GHmafBIw3j0935Ps
cieE8JrgywZJxenNJAYxajOoytW4QmBxBmA+9SjM1VWbQ4q1HXETvWKZTAF2DOmj
o1MwUTAdBgNVHQ4EFgQUzzm1kM89XMXXNHVfVhaFMgv9nk4wHwYDVR0jBBgwFoAU
zzm1kM89XMXXNHVfVhaFMgv9nk4wDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQD
AgNIADBFAiEA7Gh+otrKAgykpKDG3AS1t8MXNmgUPAuMu4etkWgV4Z0CIAQL1Ej+
7BhCWz3ERdvPv/L8lSVuchCFZzANp/IT5KYl
-----END CERTIFICATE-----
";

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();
        let node_ca = dir.path().join("node-extra-ca.pem");
        let lody_ca = dir.path().join("lody-ca.pem");
        let cli_ca = dir.path().join("cli-ca.pem");
        for path in [&node_ca, &lody_ca, &cli_ca] {
            std::fs::write(path, SYNTHETIC_CA_PEM).unwrap();
        }

        // Dead trap proxy: if discovery fails to honor NO_PROXY, it hits this listener and fails 502.
        let trap_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        trap_listener.set_nonblocking(true).unwrap();
        let trap_port = trap_listener.local_addr().unwrap().port();
        let trap_hit = Arc::new(AtomicBool::new(false));
        let trap_done = Arc::new(AtomicBool::new(false));
        let trap_hit_c = Arc::clone(&trap_hit);
        let trap_done_c = Arc::clone(&trap_done);
        let trap_thread = std::thread::spawn(move || {
            while !trap_done_c.load(Ordering::SeqCst) {
                if let Ok((mut stream, _)) = trap_listener.accept() {
                    trap_hit_c.store(true, Ordering::SeqCst);
                    drop(
                        stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"),
                    );
                }
                std::thread::yield_now();
            }
        });

        let disc_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let disc_port = disc_listener.local_addr().unwrap().port();
        let disc_origin = format!("http://127.0.0.1:{disc_port}");
        let disc_origin_resp = disc_origin.clone();
        let disc_hits = Arc::new(AtomicUsize::new(0));
        let disc_hits_c = Arc::clone(&disc_hits);
        let disc_thread = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = disc_listener.accept().unwrap();
                disc_hits_c.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 2048];
                drop(stream.read(&mut buf));
                let body = serde_json::json!({
                    "schemaVersion": 1,
                    "instanceId": "inst-proxy-test",
                    "controlApiUrl": format!("{disc_origin_resp}/api"),
                    "authIssuerUrl": format!("{disc_origin_resp}/auth"),
                    "capabilities": { "features": { "capabilities": ["cloudSync"] } }
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });

        // 1. Transient HTTPS_PROXY + NO_PROXY + NODE_EXTRA_CA_CERTS in env:
        //    - discovery honors NO_PROXY (never hits trap proxy)
        //    - server-profile.json leaves https_proxy: null and no_proxy: [], while storing CA bundle path
        let transient_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            lody_env::keys::HTTPS_PROXY => Some(format!("http://127.0.0.1:{trap_port}")),
            lody_env::keys::NO_PROXY => Some("127.0.0.1,.corp.internal".to_string()),
            _ => None,
        })
        .unwrap();
        let node_extra_ca = env_ca_bundle_path_from_lookup(|key| match key {
            "NODE_EXTRA_CA_CERTS" => Some(node_ca.to_string_lossy().into_owned()),
            _ => None,
        });
        assert_eq!(node_extra_ca, Some(node_ca.clone()));

        let no_cli_flags = LoginNetworkOverrides::default();
        let saved = execute_login_with_network_and_ca(
            &transient_env,
            &disc_origin,
            &no_cli_flags,
            node_extra_ca,
        )
        .expect("discovery should bypass trap proxy via NO_PROXY");
        assert!(!trap_hit.load(Ordering::SeqCst));
        assert_eq!(saved.network.https_proxy, None);
        assert!(saved.network.no_proxy.is_empty());
        assert_eq!(saved.network.custom_ca_bundle_path, Some(node_ca.clone()));

        let profile_raw: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(data_dir.join("server-profile.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            profile_raw["network"]["https_proxy"],
            serde_json::Value::Null
        );
        assert_eq!(profile_raw["network"]["no_proxy"], serde_json::json!([]));
        assert_eq!(
            profile_raw["network"]["custom_ca_bundle_path"],
            serde_json::json!(node_ca.to_string_lossy())
        );
        assert_eq!(
            profile_raw["network"]["connect_timeout_ms"],
            serde_json::json!(10_000)
        );

        // After closing transient HTTPS_PROXY, runtime composition resolves cleanly without any dead proxy.
        let clean_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            _ => None,
        })
        .unwrap();
        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let (resolved, _) =
            resolve_connected_composition(&clean_env, &clock).expect("compose without env proxy");
        let loaded_backend = resolved.backend.expect("backend from server profile");
        assert_eq!(loaded_backend.profile().network.https_proxy, None);
        assert_eq!(
            loaded_backend.profile().network.custom_ca_bundle_path,
            Some(node_ca.clone())
        );

        // 2. Explicit CLI flags (--https-proxy, --no-proxy, --ca-bundle) persist cleanly,
        //    and LODY_CA_BUNDLE outranks NODE_EXTRA_CA_CERTS when CLI CA is absent.
        let both_ca = env_ca_bundle_path_from_lookup(|key| match key {
            "LODY_CA_BUNDLE" => Some(lody_ca.to_string_lossy().into_owned()),
            "NODE_EXTRA_CA_CERTS" => Some(node_ca.to_string_lossy().into_owned()),
            _ => None,
        });
        assert_eq!(both_ca, Some(lody_ca.clone()));
        let env_without_proxy = HostEnv::from_lookup(|key| match key {
            lody_env::keys::HOME => Some(home.to_string_lossy().into_owned()),
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            _ => None,
        })
        .unwrap();

        let args = vec![
            "login".to_string(),
            "--server".to_string(),
            disc_origin.clone(),
            "--https-proxy".to_string(),
            "http://explicit-proxy:3128".to_string(),
            "--no-proxy=127.0.0.1,.corp.local".to_string(),
            "--ca-bundle".to_string(),
            cli_ca.to_string_lossy().into_owned(),
        ];
        let (overrides, stripped) = extract_login_network_flags(&args).unwrap();
        assert_eq!(
            stripped,
            vec![
                "login".to_string(),
                "--server".to_string(),
                disc_origin.clone()
            ]
        );
        // Transient env proxy NOT active in discovery/persist when explicit override points at explicit-proxy,
        // and NO_PROXY still bypasses explicit-proxy for 127.0.0.1 during discovery.
        let saved_explicit = execute_login_with_network_and_ca(
            &env_without_proxy,
            &disc_origin,
            &overrides,
            both_ca,
        )
        .expect("explicit login discovery succeeds with NO_PROXY");
        assert_eq!(
            saved_explicit.network.https_proxy.as_deref(),
            Some("http://explicit-proxy:3128")
        );
        assert_eq!(
            saved_explicit.network.no_proxy,
            vec!["127.0.0.1", ".corp.local"]
        );
        assert_eq!(saved_explicit.network.custom_ca_bundle_path, Some(cli_ca));

        trap_done.store(true, Ordering::SeqCst);
        trap_thread.join().unwrap();
        disc_thread.join().unwrap();
        assert_eq!(disc_hits.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn storage_only_oneshot_drop_releases_storage_lease_and_engine_lock() {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let data_dir = tmp.path().join("data");
        let locks_dir = tmp.path().join("locks");
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        std::fs::create_dir_all(&locks_dir).expect("create locks dir");

        let host_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::LODY_DATA_DIR => Some(data_dir.to_string_lossy().into_owned()),
            lody_env::keys::LODY_LOCKS_DIR => Some(locks_dir.to_string_lossy().into_owned()),
            lody_env::keys::HOME => Some(tmp.path().to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            _ => None,
        })
        .expect("construct isolated HostEnv");

        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let (runtime, hub) = compose_runtime(
            &host_env,
            data_dir.clone(),
            false,
            None,
            StorageLeaseMode::StorageOnly,
            Arc::clone(&clock),
            ids,
        )
        .expect("compose_runtime");

        let contended = lody_sqlite::FileStorageLease::acquire(
            &locks_dir,
            StorageLeaseMode::OnlineHost,
            std::time::Duration::ZERO,
            clock.as_ref(),
        )
        .err()
        .expect("OnlineHost lease must fail while StorageOnly runtime is alive");
        assert_eq!(contended.kind, PortErrorKind::Timeout);

        drop(hub);
        drop(runtime);

        let lease = lody_sqlite::FileStorageLease::acquire(
            &locks_dir,
            StorageLeaseMode::OnlineHost,
            std::time::Duration::ZERO,
            clock.as_ref(),
        )
        .expect("OnlineHost lease must be acquirable immediately after dropping runtime");
        let reopened = lody_engine::LoroEngineHub::open_dir(
            &data_dir,
            lody_ports::MachineId("after-drop".to_string()),
        )
        .expect("LoroEngineHub must reopen immediately after dropping runtime");
        drop(reopened);
        drop(lease);
    }

    #[cfg(feature = "connected")]
    #[test]
    fn connected_storage_only_oneshot_drop_releases_storage_lease_and_engine_lock() {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let data_root = tmp.path().join("data");
        let locks_dir = tmp.path().join("locks");
        std::fs::create_dir_all(&data_root).expect("create data root");
        std::fs::create_dir_all(&locks_dir).expect("create locks dir");

        let self_hosted_doc = r#"{
            "schemaVersion": 1,
            "instanceId": "inst-oneshot-lease",
            "controlApiUrl": "http://127.0.0.1:46777",
            "authIssuerUrl": "http://127.0.0.1:46777",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        }"#;
        let profile = lody_backend::ServerProfile::from_discovery_json(
            "http://127.0.0.1:46777",
            self_hosted_doc,
            lody_ports::BackendNetworkPolicy::default(),
        )
        .expect("self-hosted profile");
        lody_backend::save_server_profile(&data_root, &profile).expect("save profile");
        let scoped_dir = profile.scoped_data_dir(&data_root);
        std::fs::create_dir_all(&scoped_dir).expect("create scoped dir");
        std::fs::write(
            scoped_dir.join("credentials.json"),
            serde_json::json!({
                "token": "tok_oneshot_lease_test",
                "user": { "id": "u_oneshot_lease" }
            })
            .to_string(),
        )
        .expect("write credentials");

        let host_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::LODY_DATA_DIR => Some(data_root.to_string_lossy().into_owned()),
            lody_env::keys::LODY_LOCKS_DIR => Some(locks_dir.to_string_lossy().into_owned()),
            lody_env::keys::HOME => Some(tmp.path().to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            _ => None,
        })
        .expect("construct isolated HostEnv");

        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let (resolved, cloud_bridge) =
            resolve_connected_composition(&host_env, &clock).expect("resolve connected");
        assert!(cloud_bridge.is_some(), "expected cloud_bridge for profile");

        let (runtime, hub, bundle) = compose_runtime_connected(
            false,
            &host_env,
            resolved.effective_data_dir.clone(),
            resolved.has_isolated_backend_profile,
            resolved.backend,
            StorageLeaseMode::StorageOnly,
            Arc::clone(&clock),
            ids,
            None,
        )
        .expect("compose_runtime_connected");
        bundle
            .bind_and_restore_sync(&runtime, hub, None)
            .expect("bind_and_restore_sync");

        drop(bundle);
        drop(cloud_bridge);
        drop(runtime);

        let lease = lody_sqlite::FileStorageLease::acquire(
            &locks_dir,
            StorageLeaseMode::OnlineHost,
            std::time::Duration::ZERO,
            clock.as_ref(),
        )
        .expect("OnlineHost lease must be acquirable immediately after dropping connected runtime");
        let reopened = lody_engine::LoroEngineHub::open_dir(
            &resolved.effective_data_dir,
            lody_ports::MachineId("after-drop".to_string()),
        )
        .expect("LoroEngineHub must reopen immediately after dropping connected runtime");
        drop(reopened);
        drop(lease);
    }

    #[cfg(feature = "connected")]
    #[test]
    fn explicit_pair_plans_use_device_only_and_prepare_paired_despite_credentials() {
        let parse = |args: &[&str]| {
            parse_cli_args(&args.iter().map(|s| (*s).to_string()).collect::<Vec<_>>())
                .expect("parse cli args")
        };

        for args in [
            vec!["pair", "--offer", "tok_synth"],
            vec!["pair", "--offer", "tok_synth", "--json", "--start"],
            vec!["machine", "pair", "--offer", "tok_synth"],
            vec!["machine", "pair", "--offer", "tok_synth", "--start"],
            vec!["daemon", "start", "--paired-workspace", "acct/ws"],
            vec!["start", "--paired-workspace", "acct/ws"],
            vec!["daemon", "runner", "--paired-workspace", "acct/ws"],
            vec!["daemon-runner"],
        ] {
            let plan = parse(&args);
            assert!(
                is_device_only_plan(Some(&plan)),
                "expected device_only=true for {args:?}"
            );
        }

        for args in [
            vec!["start"],
            vec!["daemon", "start"],
            vec!["status"],
            vec!["session", "list"],
            vec!["login"],
            vec!["logout"],
        ] {
            let plan = parse(&args);
            assert!(
                !is_device_only_plan(Some(&plan)),
                "expected device_only=false for {args:?}"
            );
        }

        let tmp = tempfile::tempdir().expect("create tempdir");
        let data_root = tmp.path().join("data");
        let locks_dir = tmp.path().join("locks");
        std::fs::create_dir_all(&data_root).expect("create data root");
        std::fs::create_dir_all(&locks_dir).expect("create locks dir");

        let self_hosted_doc = r#"{
            "schemaVersion": 1,
            "instanceId": "inst-pair-device-only",
            "controlApiUrl": "http://127.0.0.1:46888",
            "authIssuerUrl": "http://127.0.0.1:46888",
            "capabilities": { "features": { "capabilities": ["cloudSync"] } }
        }"#;
        let profile = lody_backend::ServerProfile::from_discovery_json(
            "http://127.0.0.1:46888",
            self_hosted_doc,
            lody_ports::BackendNetworkPolicy::default(),
        )
        .expect("self-hosted profile");
        lody_backend::save_server_profile(&data_root, &profile).expect("save profile");
        let scoped_dir = profile.scoped_data_dir(&data_root);
        std::fs::create_dir_all(&scoped_dir).expect("create scoped dir");
        std::fs::write(
            scoped_dir.join("credentials.json"),
            serde_json::json!({
                "token": "ba_device_session_token_not_api_key",
                "user": { "id": "u_pair_device_only" }
            })
            .to_string(),
        )
        .expect("write credentials");

        let host_env = HostEnv::from_lookup(|key| match key {
            lody_env::keys::LODY_DATA_DIR => Some(data_root.to_string_lossy().into_owned()),
            lody_env::keys::LODY_LOCKS_DIR => Some(locks_dir.to_string_lossy().into_owned()),
            lody_env::keys::HOME => Some(tmp.path().to_string_lossy().into_owned()),
            lody_env::keys::USER => Some("tester".to_string()),
            _ => None,
        })
        .expect("construct isolated HostEnv");

        let plan = parse(&["pair", "--offer", "tok_synth", "--json", "--start"]);
        let device_only = is_device_only_plan(Some(&plan));
        assert!(device_only);

        let clock: Arc<dyn ClockPort> = Arc::new(SystemClock::new());
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SystemIdGenerator::new());
        let (resolved, bridge) =
            resolve_backend_with_bridge(&host_env, device_only, &clock).expect("resolve backend");
        assert_eq!(resolved.effective_data_dir, scoped_dir);
        assert!(resolved.has_isolated_backend_profile);
        assert!(resolved.backend.is_none());
        assert!(bridge.is_none());

        let (runtime, hub, bundle) = compose_runtime_connected(
            device_only,
            &host_env,
            resolved.effective_data_dir,
            resolved.has_isolated_backend_profile,
            resolved.backend,
            StorageLeaseMode::StorageOnly,
            Arc::clone(&clock),
            ids,
            None,
        )
        .expect("compose_runtime_connected with prepare_paired");
        drop(bundle);
        drop(hub);
        drop(runtime);
    }
}
