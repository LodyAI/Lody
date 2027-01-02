use crate::acp_ipc::format_acp_binary_status_response;
use lody_app::{
    AppCommand, ApplicationService, LoroPendingUserTurn, PortError, PortErrorKind, PortResult,
    SessionId, VerifiedPrincipal, WorkspaceId,
};
use lody_env::HostEnv;
use lody_ports::{
    BackendPort, ClockPort, IdGeneratorPort, MachineId, ManagedArtifactSource, McpEnvVar,
    McpServerMount, McpServerTransport, StorageLeaseMode, StorageLeasePort,
};
use lody_wire::{
    MachineAcpBinaryStatusResponse, MachineAgentConfigRpcResult, MachineDiskInfoWire,
    MachineLifecycleCapabilityWire, MachinePingResponse, MachineResourceInfoWire,
    MachineStatusResponse, ManagedDaemonUpdateStatusWire, SessionCancelResponse,
    SessionDispatchTurnResponse, SessionLiveActivityWire, SessionLiveStateWire,
    SessionLiveStatusErrResponse, SessionLiveStatusOkResponse,
};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Default public base URL for managed runtime binary downloads when no mirror override is active.
pub const PUBLIC_RUNTIME_ARTIFACTS_URL: &str = "https://api.lody.ai";

pub type HostAgentEnvBuilder = Arc<dyn Fn(&Path) -> BTreeMap<String, String> + Send + Sync>;
pub type HostTerminalEnvBuilder = Arc<dyn Fn(&str) -> BTreeMap<String, String> + Send + Sync>;
pub type HostMcpStdioMountBuilder = Arc<
    dyn Fn(&SessionId, &WorkspaceId, &MachineId, &Path) -> Option<McpServerMount> + Send + Sync,
>;

/// Shared configuration inputs for [`DaemonHost::open`].
#[derive(Clone)]
pub struct DaemonHostConfig {
    pub effective_data_dir: PathBuf,
    pub host_env: Option<HostEnv>,
    pub has_isolated_backend_profile: bool,
    pub backend: Option<Arc<dyn BackendPort>>,
    pub storage_lease_mode: StorageLeaseMode,
    pub use_storage_lease: bool,
    /// Optional process-wide storage lease already acquired by the outer host (e.g. `lody-app-server`)
    /// so opening the daemon subsystem reuses it instead of self-deadlocking on `storage.lock`.
    pub preacquired_storage_lease: Option<Arc<dyn StorageLeasePort>>,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
    pub default_cwd: Option<PathBuf>,
    pub enable_mcp_stdio_mount: bool,
    pub launch_mode: Option<String>,
}

impl DaemonHostConfig {
    /// Creates a [`DaemonHostConfig`] rooted at `effective_data_dir` with online storage leasing.
    pub fn new(
        effective_data_dir: PathBuf,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        Self {
            effective_data_dir,
            host_env: None,
            has_isolated_backend_profile: false,
            backend: None,
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            use_storage_lease: true,
            preacquired_storage_lease: None,
            clock,
            ids,
            default_cwd: None,
            enable_mcp_stdio_mount: false,
            launch_mode: None,
        }
    }
}

/// Prepared platform paths, identity parameters, and environment builders passed into [`DaemonHost::open`].
pub struct DaemonHostContext {
    pub host_env: HostEnv,
    pub effective_data_dir: PathBuf,
    pub locks_dir: PathBuf,
    pub lease_mode: StorageLeaseMode,
    pub lease_wait_timeout: Duration,
    pub use_storage_lease: bool,
    pub preacquired_storage_lease: Option<Arc<dyn StorageLeasePort>>,
    pub is_default_data_dir: bool,
    pub artifact_source: ManagedArtifactSource,
    pub repos_root: PathBuf,
    pub runtimes_root: PathBuf,
    pub default_cwd: PathBuf,
    pub shell_command: (String, Vec<String>),
    pub max_concurrent_acp_starts: usize,
    pub https_proxy: Option<String>,
    pub backend: Option<Arc<dyn BackendPort>>,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
    pub agent_env_builder: HostAgentEnvBuilder,
    pub terminal_env_builder: HostTerminalEnvBuilder,
    pub mcp_stdio_mount_builder: Option<HostMcpStdioMountBuilder>,
    pub launch_mode: Option<String>,
}

/// Unified composition root wrapper shared by the `lody` daemon CLI and `lody-app-server`.
pub struct DaemonHost<R, E = ()> {
    machine_id: String,
    runtime: R,
    service: Arc<dyn ApplicationService>,
    extra: E,
}

impl<R, E> DaemonHost<R, E> {
    /// Resolves host environment, paths, storage lease timeouts, and env builders via
    /// [`prepare_daemon_host_context`] and runs `opener` to instantiate the concrete daemon runtime.
    pub fn open<F>(config: DaemonHostConfig, opener: F) -> PortResult<Self>
    where
        F: FnOnce(DaemonHostContext) -> PortResult<(String, R, Arc<dyn ApplicationService>, E)>,
    {
        let ctx = prepare_daemon_host_context(config)?;
        let (machine_id, runtime, service, extra) = opener(ctx)?;
        Ok(Self {
            machine_id,
            runtime,
            service,
            extra,
        })
    }

    /// Stable local machine identifier owning this daemon host.
    pub fn machine_id(&self) -> &str {
        &self.machine_id
    }

    /// Reference to the opened runtime handle (e.g. `Arc<DaemonRuntime>`).
    pub fn runtime(&self) -> &R {
        &self.runtime
    }

    /// Type-erased [`ApplicationService`] handle.
    pub fn service(&self) -> &Arc<dyn ApplicationService> {
        &self.service
    }

    /// Caller-supplied extra handle returned by `opener` (e.g. shared `Arc<LoroEngineHub>`).
    pub fn extra(&self) -> &E {
        &self.extra
    }

    /// Consumes the host into `(machine_id, runtime, service, extra)`.
    pub fn into_parts(self) -> (String, R, Arc<dyn ApplicationService>, E) {
        (self.machine_id, self.runtime, self.service, self.extra)
    }
}

/// Resolves [`HostEnv`], falls back cleanly to a synthetic directory-scoped env when unset,
/// and derives storage/runtime paths and spawn env builders for [`DaemonHost::open`].
pub fn prepare_daemon_host_context(config: DaemonHostConfig) -> PortResult<DaemonHostContext> {
    std::fs::create_dir_all(&config.effective_data_dir).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!(
                "failed to create daemon data dir {}: {e}",
                config.effective_data_dir.display()
            ),
            e,
        )
    })?;

    let host_env = match config.host_env {
        Some(env) => env,
        None => HostEnv::from_process()
            .or_else(|_| {
                let data_str = config.effective_data_dir.to_string_lossy().into_owned();
                HostEnv::from_lookup(|key| match key {
                    lody_env::keys::LODY_DATA_DIR | lody_env::keys::HOME => Some(data_str.clone()),
                    lody_env::keys::USER => Some("lody".to_string()),
                    _ => None,
                })
            })
            .map_err(|e| PortError::new(PortErrorKind::Internal, e))?,
    };

    let locks_dir = host_env.locks_dir(&config.effective_data_dir);
    let lease_wait_timeout = match config.storage_lease_mode {
        StorageLeaseMode::OnlineHost => Duration::from_secs(10),
        StorageLeaseMode::StorageOnly => Duration::from_secs(5),
    };
    let is_default_data_dir = host_env.is_default_data_dir && !config.has_isolated_backend_profile;

    let artifact_source = if let Some(override_url) = &host_env.runtime_base_url_override {
        ManagedArtifactSource::Mirror {
            base_url: override_url.clone(),
        }
    } else if let Some(b) = config.backend.as_ref()
        && let Some(mirror) = &b.profile().discovery.artifact_mirror_url
    {
        ManagedArtifactSource::Mirror {
            base_url: mirror.clone(),
        }
    } else {
        ManagedArtifactSource::PublicDefault {
            base_url: PUBLIC_RUNTIME_ARTIFACTS_URL.to_string(),
        }
    };

    let repos_root = config.effective_data_dir.join("repos");
    let runtimes_root = config.effective_data_dir.join("agent-binaries");
    let default_cwd = config.default_cwd.unwrap_or_else(|| {
        host_env
            .home_dir
            .clone()
            .unwrap_or_else(|| config.effective_data_dir.clone())
    });
    let shell_command = host_env.shell_command();
    let current_exe = std::env::current_exe().ok();
    let exe_for_mcp = config
        .enable_mcp_stdio_mount
        .then_some(current_exe.clone())
        .flatten();
    let env_for_agents = host_env.clone();
    let env_for_terminals = host_env.clone();
    let env_for_mcp_stdio = host_env.clone();
    let data_dir_for_mcp = config.effective_data_dir.clone();

    let agent_env_builder: HostAgentEnvBuilder =
        Arc::new(move |cmd| env_for_agents.agent_spawn_env(cmd, current_exe.as_deref()));
    let terminal_env_builder: HostTerminalEnvBuilder =
        Arc::new(move |sid| env_for_terminals.sanitized_terminal_env(sid));
    let mcp_stdio_mount_builder: Option<HostMcpStdioMountBuilder> = exe_for_mcp.map(|exe| {
        let builder: HostMcpStdioMountBuilder = Arc::new(move |sid, ws, mid, cwd| {
            let env_map = env_for_mcp_stdio.mcp_stdio_spawn_env(
                &data_dir_for_mcp,
                &sid.0,
                &ws.0,
                &mid.0,
                cwd,
                None,
            );
            let env_vec: Vec<McpEnvVar> = env_map
                .into_iter()
                .map(|(name, value)| McpEnvVar { name, value })
                .collect();
            Some(McpServerMount {
                name: "lody".to_string(),
                transport: McpServerTransport::Stdio {
                    command: exe.clone(),
                    args: vec!["mcp-stdio".to_string()],
                    env: env_vec,
                },
            })
        });
        builder
    });

    Ok(DaemonHostContext {
        max_concurrent_acp_starts: host_env.max_concurrent_acp_starts,
        https_proxy: host_env.https_proxy.clone(),
        host_env,
        effective_data_dir: config.effective_data_dir,
        locks_dir,
        lease_mode: config.storage_lease_mode,
        lease_wait_timeout,
        use_storage_lease: config.use_storage_lease,
        preacquired_storage_lease: config.preacquired_storage_lease,
        is_default_data_dir,
        artifact_source,
        repos_root,
        runtimes_root,
        default_cwd,
        shell_command,
        backend: config.backend,
        clock: config.clock,
        ids: config.ids,
        agent_env_builder,
        terminal_env_builder,
        mcp_stdio_mount_builder,
        launch_mode: config.launch_mode,
    })
}

/// Shared assembly macro eliminating duplicated `DaemonDependencies` wiring across
/// `bins/lody` and `bins/lody-app-server` while keeping crate dependency boundaries strict.
#[macro_export]
macro_rules! open_standard_daemon_host {
    (
        config: $config:expr,
        in_memory_hub: $in_memory_hub:expr,
        sorbet_control: $sorbet_control:expr,
        e2ee_trust: $e2ee_trust:expr,
        e2ee_remote_control_enabled: $e2ee_remote_control_enabled:expr $(,)?
    ) => {{
        $crate::DaemonHost::open($config, |ctx| {
            let in_memory_hub: ::std::option::Option<::std::sync::Arc<lody_engine::LoroEngineHub>> =
                $in_memory_hub;
            let sorbet_control: ::std::option::Option<
                ::std::sync::Arc<dyn lody_agent::SorbetControlPort>,
            > = $sorbet_control;
            let e2ee_trust: ::std::option::Option<
                ::std::sync::Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>,
            > = $e2ee_trust;

            let sorbet_control = sorbet_control.unwrap_or_else(|| {
                ::std::sync::Arc::new(lody_agent::sorbet_control::NodeSorbetControl::new(
                    lody_agent::sorbet_control::SorbetControlHost {
                        data_dir: ctx.effective_data_dir.clone(),
                        sorbet_data_dir: ctx.host_env.sorbet_data_dir(),
                        install_root: ctx.runtimes_root.clone(),
                        artifact_source: ctx.artifact_source.clone(),
                        proxy_url: ctx.https_proxy.clone(),
                        env: (ctx.agent_env_builder)(::std::path::Path::new("")),
                    },
                ))
            });

            let storage_lease =
                if let ::std::option::Option::Some(lease) = ctx.preacquired_storage_lease {
                    ::std::option::Option::Some(lease)
                } else if ctx.use_storage_lease {
                    ::std::option::Option::Some(::std::sync::Arc::new(
                        lody_sqlite::FileStorageLease::acquire(
                            &ctx.locks_dir,
                            ctx.lease_mode,
                            ctx.lease_wait_timeout,
                            ctx.clock.as_ref(),
                        )?,
                    )
                        as ::std::sync::Arc<dyn lody_ports::StorageLeasePort>)
                } else {
                    ::std::option::Option::None
                };

            let identity_store = ::std::sync::Arc::new(
                lody_sqlite::LocalMachineIdentityStore::new(lody_sqlite::MachineIdentityConfig {
                    data_dir: ctx.effective_data_dir.clone(),
                    is_default_data_dir: ctx.is_default_data_dir,
                    namespace: ctx.host_env.platform.namespace().to_string(),
                    user_identity: ctx.host_env.user_identity.clone(),
                    state_anchor_dir: ctx.host_env.state_anchor_dir.clone(),
                    platform: lody_env::HostEnv::os_platform_tag(),
                })
                .with_clock(::std::sync::Arc::clone(&ctx.clock)),
            );

            let machine_id = match &in_memory_hub {
                ::std::option::Option::Some(hub) => hub.machine_id().clone(),
                ::std::option::Option::None => identity_store.get_or_create_machine_id()?,
            };
            let machine_id_str = machine_id.0.clone();

            let diff_store = ::std::sync::Arc::new(lody_worktree::LocalTurnDiffStore::new(
                &ctx.effective_data_dir,
            ));
            let layout = lody_sqlite::SqliteDataLayout::with_machine_id(
                &ctx.effective_data_dir,
                machine_id.0.clone(),
            );
            let schedule_ledger = ::std::sync::Arc::new(
                lody_sqlite::SqliteScheduleLedgerStore::open(&layout.schedules_db())?,
            )
                as ::std::sync::Arc<dyn lody_ports::ScheduleLedgerPort>;
            let automation_store =
                ::std::sync::Arc::new(lody_sqlite::SqliteAutomationStore::new(layout.clone()))
                    as ::std::sync::Arc<dyn lody_ports::AutomationStorePort>;
            let bot_trigger_store =
                ::std::sync::Arc::new(lody_sqlite::SqliteBotTriggerStore::new(layout.clone()))
                    as ::std::sync::Arc<dyn lody_ports::BotTriggerStorePort>;
            let automation_sandbox = ::std::sync::Arc::new(
                lody_sandbox::QuickJsAutomationSandbox::default()
                    .with_clock(::std::sync::Arc::clone(&ctx.clock)),
            )
                as ::std::sync::Arc<dyn lody_ports::AutomationSandboxPort>;
            let pr_poller_store = ::std::sync::Arc::new(lody_sqlite::SqlitePrPollerStore::open(
                layout.pr_poller_db(),
            )?)
                as ::std::sync::Arc<dyn lody_ports::PrPollerStorePort>;
            let sqlite = ::std::sync::Arc::new(lody_sqlite::SqliteStore::open(layout)?);
            let engine_hub = match in_memory_hub {
                ::std::option::Option::Some(hub) => hub,
                ::std::option::Option::None => lody_engine::LoroEngineHub::open_dir(
                    &ctx.effective_data_dir,
                    machine_id.clone(),
                )?,
            };
            engine_hub.set_clock(::std::sync::Arc::clone(&ctx.clock));
            diff_store.set_local_workspaces(::std::sync::Arc::clone(&engine_hub)
                as ::std::sync::Arc<dyn lody_ports::LocalWorkspacesPort>);
            {
                let base_env = (ctx.agent_env_builder)(::std::path::Path::new(""));
                lody_agent::login_shell_env::warmup_login_shell_env(
                    base_env.clone(),
                    ::std::sync::Arc::clone(&ctx.clock),
                );
                let hub_weak = ::std::sync::Arc::downgrade(&engine_hub);
                if let ::std::result::Result::Err(err) = ::std::thread::Builder::new()
                    .name("lody-node-version-probe".to_string())
                    .spawn(move || {
                        let initial = lody_agent::detect_node_version_for_env(
                            &base_env,
                            ::std::option::Option::None,
                        );
                        let detected = if let ::std::option::Option::Some(ver) = initial {
                            ::std::option::Option::Some(ver)
                        } else if hub_weak.strong_count() == 0 {
                            ::std::option::Option::None
                        } else {
                            lody_agent::login_shell_env::get_cached_login_shell_env()
                                .filter(|_| hub_weak.strong_count() > 0)
                                .and_then(|shell_env| {
                                    lody_agent::detect_node_version_for_env(
                                        &base_env,
                                        ::std::option::Option::Some(&shell_env),
                                    )
                                })
                        };
                        if let ::std::option::Option::Some(ver) = detected
                            && let ::std::option::Option::Some(hub) = hub_weak.upgrade()
                        {
                            hub.set_host_node_version(::std::option::Option::Some(ver));
                        }
                    })
                {
                    lody_telemetry::tracing::debug!(
                        error = %err,
                        "host.node_version_probe_spawn_failed"
                    );
                }
            }

            let mut runtime = lody_runtime::DaemonRuntime::new(lody_runtime::DaemonDependencies {
                machine_id,
                identity: identity_store as ::std::sync::Arc<dyn lody_ports::MachineIdentityPort>,
                default_cwd: ctx.default_cwd,
                shell_command: ctx.shell_command,
                agent_env_builder: ::std::sync::Arc::clone(&ctx.agent_env_builder),
                terminal_env_builder: ctx.terminal_env_builder,
                storage_lease_mode: ctx.lease_mode,
                storage_lease,
                engine: ::std::sync::Arc::new(lody_engine::RepoEngineClient::new(
                    ::std::sync::Arc::clone(&engine_hub),
                )),
                history: ::std::sync::Arc::new(lody_engine::RoostHistoryStore::new(
                    ::std::sync::Arc::clone(&engine_hub),
                )),
                inbox: sqlite as ::std::sync::Arc<dyn lody_ports::InboxStorePort>,
                projects: ::std::sync::Arc::new(lody_engine::FlockProjectStore::local(
                    ::std::sync::Arc::clone(&engine_hub),
                )),
                schedule_repo: ::std::sync::Arc::new(
                    lody_engine::EngineScheduleRepo::new(::std::sync::Arc::clone(&engine_hub))
                        .with_clock(::std::sync::Arc::clone(&ctx.clock)),
                )
                    as ::std::sync::Arc<dyn lody_ports::ScheduleRepoPort>,
                schedule_ledger,
                automation_store,
                automation_sandbox,
                pr_poller_store,
                github_poller: ::std::sync::Arc::new(
                    ctx.host_env
                        .e2e_github_api_url()
                        .map(lody_runtime::HttpGithubPollerClient::new)
                        .unwrap_or_default()
                        .with_proxy_url(ctx.https_proxy.clone())
                        .with_ca_bundle(ctx.host_env.custom_ca_bundle_path.clone())
                        .with_clock(::std::sync::Arc::clone(&ctx.clock)),
                )
                    as ::std::sync::Arc<dyn lody_ports::GithubPollerClientPort>,
                diff_store,
                artifacts: ::std::sync::Arc::new(
                    lody_agent::ManagedArtifactInstaller::with_install_root(
                        ctx.artifact_source,
                        ctx.runtimes_root,
                    )
                    .with_launch_paths((ctx.agent_env_builder)(::std::path::Path::new("")))
                    .with_proxy_url(ctx.https_proxy)
                    .with_gh_shim_session_bin_root(ctx.effective_data_dir.join("gh-session-bin"))
                    .with_effects(
                        ::std::sync::Arc::clone(&ctx.clock),
                        ::std::sync::Arc::clone(&ctx.ids),
                    ),
                ),
                acp: ::std::sync::Arc::new(lody_agent::StdioAcpLauncher::new(
                    ctx.max_concurrent_acp_starts,
                )),
                pty: ::std::sync::Arc::new(lody_runtime::PortablePtyManager::new()),
                worktree: ::std::sync::Arc::new(lody_worktree::GitWorktreeManager::new(
                    ctx.repos_root,
                )),
                backend: ctx.backend,
                clock: ctx.clock,
                ids: ctx.ids,
            })
            .with_data_dir(ctx.effective_data_dir)
            .with_sorbet_data_dir(ctx.host_env.sorbet_data_dir())
            .with_bot_trigger_store(bot_trigger_store)
            .with_data_plane(::std::sync::Arc::clone(&engine_hub)
                as ::std::sync::Arc<dyn lody_ports::DataPlaneSyncPort>)
            .with_local_workspaces(::std::sync::Arc::clone(&engine_hub)
                as ::std::sync::Arc<dyn lody_ports::LocalWorkspacesPort>)
            .with_sorbet_control(sorbet_control)
            .with_e2ee_remote_control($e2ee_remote_control_enabled);

            if let ::std::option::Option::Some(trust) = e2ee_trust {
                runtime = runtime.with_e2ee_trust(trust);
            }
            if let ::std::option::Option::Some(builder) = ctx.mcp_stdio_mount_builder {
                runtime = runtime.with_mcp_stdio_mount_builder(builder);
            }
            if let ::std::option::Option::Some(mode) = ctx.launch_mode {
                runtime = runtime.with_launch_mode(mode);
            }

            let runtime = ::std::sync::Arc::new(runtime);
            runtime.enable_default_provider_setup();
            engine_hub.set_preview_control_enabled(lody_app::ApplicationService::has_web_preview(
                runtime.as_ref(),
            ));
            let service = ::std::sync::Arc::clone(&runtime)
                as ::std::sync::Arc<dyn lody_app::ApplicationService>;
            ::std::result::Result::Ok((machine_id_str, runtime, service, engine_hub))
        })
    }};
}

fn serialize_wire<T: Serialize>(value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

fn extract_session_id(params: &Value, hint: Option<&str>) -> Option<String> {
    params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| hint.map(str::trim).filter(|s| !s.is_empty()))
        .map(ToOwned::to_owned)
}

fn extract_input_blocks_text(blocks: &[Value]) -> String {
    blocks
        .iter()
        .filter(|i| i.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|i| i.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n")
}

fn extract_steer_prompt_text(payload: &Value) -> String {
    if let Some(prompt) = payload.get("prompt").and_then(Value::as_str)
        && !prompt.is_empty()
    {
        return prompt.to_string();
    }
    if let Some(prompt) = payload
        .pointer("/inputConfig/prompt")
        .and_then(Value::as_str)
        && !prompt.is_empty()
    {
        return prompt.to_string();
    }
    payload
        .pointer("/inputConfig/inputBlocks")
        .and_then(Value::as_array)
        .map(|blocks| extract_input_blocks_text(blocks))
        .unwrap_or_default()
}

fn parse_optional_bool_flag(params: &Value, key: &str) -> PortResult<bool> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(v)) => Ok(*v),
        Some(_) => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("params.{key} must be a boolean"),
        )),
    }
}

pub fn read_daemon_update_status(
    data_dir: &Path,
    machine_id: &str,
    cli_version: &str,
) -> Option<Option<ManagedDaemonUpdateStatusWire>> {
    let state = match crate::runner::load_runner_state(data_dir) {
        Ok(Some(state)) => state,
        Ok(None) => return Some(None),
        Err(err) => {
            lody_telemetry::tracing::warn!(
                error = %err.message,
                "runner state could not be read for machine/status daemonUpdate"
            );
            return None;
        }
    };
    if let Some(op) = state.pending_upgrade {
        return Some(Some(ManagedDaemonUpdateStatusWire {
            service_instance_id: machine_id.to_string(),
            request_id: op.operation_id,
            phase: "preparing".to_string(),
            target_version: op.candidate.version,
            previous_version: state.current_release.version,
        }));
    }
    if let Some(outcome) = state.last_outcome {
        let phase = match outcome.outcome {
            crate::runner::UpgradeOutcomeKind::Waiting => "waiting",
            crate::runner::UpgradeOutcomeKind::Applied => {
                if cli_version != outcome.running_version {
                    "unconfirmed"
                } else {
                    "applied"
                }
            }
            crate::runner::UpgradeOutcomeKind::RolledBack => {
                if cli_version != state.current_release.version {
                    "unconfirmed"
                } else {
                    "rolled-back"
                }
            }
            crate::runner::UpgradeOutcomeKind::PreparationFailed
            | crate::runner::UpgradeOutcomeKind::DrainFailed
            | crate::runner::UpgradeOutcomeKind::RollbackFailed => "failed",
        };
        let target_version = if outcome.running_version.is_empty() {
            state.current_release.version.clone()
        } else {
            outcome.running_version
        };
        let previous_version = state
            .last_healthy_release
            .map(|r| r.version)
            .unwrap_or(state.current_release.version);
        return Some(Some(ManagedDaemonUpdateStatusWire {
            service_instance_id: machine_id.to_string(),
            request_id: outcome.operation_id,
            phase: phase.to_string(),
            target_version,
            previous_version,
        }));
    }
    Some(None)
}

/// Shared `machine/status` handler across `/machine-rpc`, `/session-control`, and `lody-app-server`.
pub(crate) async fn execute_machine_status(
    service: Arc<dyn ApplicationService>,
    machine_id: &str,
    caller: VerifiedPrincipal,
    params: &Value,
    runner_ctx: Option<(&Path, &str)>,
) -> PortResult<Value> {
    let include_disk = parse_optional_bool_flag(params, "includeDisk")?;
    let include_daemon_update = parse_optional_bool_flag(params, "includeDaemonUpdate")?;
    let status_res =
        tokio::task::spawn_blocking(move || service.machine_status(&caller, include_disk))
            .await
            .map_err(|e| {
                PortError::from_source(PortErrorKind::Internal, "machine_status task failed", e)
            })?;
    let mut response = match status_res {
        Ok(snapshot) => MachineStatusResponse::ok(
            machine_id.to_string(),
            snapshot.resources.map(MachineResourceInfoWire::from),
            Some(MachineLifecycleCapabilityWire::from(snapshot.lifecycle)),
        )
        .with_disk(snapshot.disk.map(MachineDiskInfoWire::from)),
        Err(err) if err.kind == PortErrorKind::Forbidden => return Err(err),
        Err(err) => MachineStatusResponse::err(machine_id.to_string(), None, err.message),
    };
    if include_daemon_update && let Some((data_dir, cli_version)) = runner_ctx {
        let daemon_update = read_daemon_update_status(data_dir, machine_id, cli_version);
        response = response.with_daemon_update(daemon_update);
    }
    serialize_wire(response)
}

/// Shared `session/steer` handler aligned with `/session-control` semantics.
pub(crate) async fn execute_session_steer(
    service: Arc<dyn ApplicationService>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    session_id_hint: Option<&str>,
    payload: &Value,
) -> PortResult<Value> {
    let sid_str = extract_session_id(payload, session_id_hint)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId"))?;
    let user_turn_id = payload
        .get("userTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("turn-steer")
        .to_string();
    let expected_turn_id = payload
        .get("expectedTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let prompt_fallback = extract_steer_prompt_text(payload);
    let mut turn = build_pending_turn_from_payload(
        user_turn_id.clone(),
        payload,
        payload.get("inputConfig").and_then(Value::as_object),
    );
    if turn.prompt.is_empty() && !prompt_fallback.is_empty() {
        turn.prompt = prompt_fallback;
    }
    let session_id = SessionId(sid_str.clone());
    let outcome = tokio::task::spawn_blocking(move || {
        service.steer_session_rpc(
            &caller,
            &workspace_id,
            &session_id,
            expected_turn_id.as_deref(),
            turn,
        )
    })
    .await
    .map_err(|e| {
        PortError::from_source(PortErrorKind::Internal, "session_steer task failed", e)
    })??;
    Ok(crate::ipc::steer_rpc_response_value(
        sid_str,
        user_turn_id,
        outcome,
    ))
}

fn build_pending_turn_from_payload(
    user_turn_id: String,
    payload: &Value,
    input_cfg: Option<&serde_json::Map<String, Value>>,
) -> LoroPendingUserTurn {
    let Some(input_cfg) = input_cfg else {
        return LoroPendingUserTurn {
            turn_id: user_turn_id,
            user_id: payload
                .get("userId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            prompt: String::new(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        };
    };
    let prompt_from_cfg = input_cfg
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let input_blocks = input_cfg
        .get("inputBlocks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let prompt = if !prompt_from_cfg.is_empty() {
        prompt_from_cfg
    } else {
        extract_input_blocks_text(&input_blocks)
    };
    let mut config_option_values = BTreeMap::new();
    if let Some(obj) = input_cfg
        .get("configOptionValues")
        .and_then(Value::as_object)
    {
        for (k, v) in obj {
            if !v.is_null() {
                config_option_values.insert(k.clone(), v.clone());
            }
        }
    }
    LoroPendingUserTurn {
        turn_id: user_turn_id,
        user_id: payload
            .get("userId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        prompt,
        input_blocks,
        mcp_server_ids: lody_ports::read_turn_mcp_server_ids(payload.get("inputConfig")),
        agent_config_id: lody_ports::read_turn_agent_config_id(payload.get("inputConfig")),
        cli_type: input_cfg
            .get("cliType")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        agent_type: input_cfg
            .get("agentType")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        mode_id: input_cfg
            .get("modeId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        model_id: input_cfg
            .get("modelId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        config_option_values,
        status: "pending".to_string(),
    }
}

/// Parses a `session/dispatch-turn` params JSON object into `(session_id, LoroPendingUserTurn)`.
pub fn parse_dispatch_turn_payload(
    payload: &Value,
) -> Result<(String, LoroPendingUserTurn), (String, String, String)> {
    parse_dispatch_turn_payload_with_hint(payload, None)
}

/// Parses a `session/dispatch-turn` params JSON object using an optional outer `sessionId` hint.
pub fn parse_dispatch_turn_payload_with_hint(
    payload: &Value,
    session_id_hint: Option<&str>,
) -> Result<(String, LoroPendingUserTurn), (String, String, String)> {
    let sid_str = extract_session_id(payload, session_id_hint).unwrap_or_default();
    let user_turn_id = payload
        .get("userTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if sid_str.is_empty() || user_turn_id.is_empty() {
        return Err((
            sid_str,
            user_turn_id,
            "missing sessionId or userTurnId".to_string(),
        ));
    }
    let Some(input_cfg) = payload.get("inputConfig").and_then(Value::as_object) else {
        return Err((
            sid_str,
            user_turn_id,
            "Dispatch turn input config could not be parsed.".to_string(),
        ));
    };
    let turn = build_pending_turn_from_payload(user_turn_id, payload, Some(input_cfg));
    Ok((sid_str, turn))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedCancelSessionParams {
    pub(crate) turn_id: Option<lody_app::TurnId>,
    pub(crate) subagent_task_id: Option<String>,
    pub(crate) cancel_id: Option<String>,
    pub(crate) pause_inbox: bool,
}

fn parse_optional_nonempty_str(params: &Value, key: &str) -> PortResult<Option<String>> {
    let Some(val) = params.get(key) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let Some(raw) = val.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("params.{key} must be a non-empty string"),
        ));
    };
    Ok(Some(raw.to_string()))
}

pub(crate) fn parse_cancel_session_params(params: &Value) -> PortResult<ParsedCancelSessionParams> {
    let turn_id = parse_optional_nonempty_str(params, "turnId")?.map(lody_app::TurnId);
    let subagent_task_id = parse_optional_nonempty_str(params, "subagentTaskId")?;
    let cancel_id = parse_optional_nonempty_str(params, "cancelId")?;
    let explicit_pause_inbox = match params.get("pauseInbox") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.pauseInbox must be a boolean",
            ));
        }
    };
    let pause_inbox = explicit_pause_inbox.unwrap_or_else(|| cancel_id.is_some());
    Ok(ParsedCancelSessionParams {
        turn_id,
        subagent_task_id,
        cancel_id,
        pause_inbox,
    })
}

/// Dispatches unified core `machine/*` and `session/*` control RPCs across `lody` HTTP IPC
/// and `lody-app-server` `machine/rpc`, producing canonical `lody-wire` payloads (`"type"`, `"success"`).
pub async fn dispatch_machine_rpc_value(
    service: Arc<dyn ApplicationService>,
    machine_id: &str,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    method: &str,
    session_id_hint: Option<&str>,
    params: &Value,
) -> PortResult<Value> {
    if let Some(hint) = session_id_hint.map(str::trim).filter(|s| !s.is_empty()) {
        for key in ["sessionId", "session_id"] {
            if let Some(val) = params.get(key)
                && !val.is_null()
            {
                let Some(raw) = val.as_str().map(str::trim) else {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("params.{key} must be a string"),
                    ));
                };
                if raw != hint {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        format!("params.{key} does not match bound sessionId"),
                    ));
                }
            }
        }
    }
    if let VerifiedPrincipal::AgentSession {
        workspace_id: caller_ws,
        ..
    } = &caller
        && caller_ws != &workspace_id
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "agent session principal workspace mismatch",
        ));
    }

    match method.trim() {
        "machine/ping" => {
            let request_id = params
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("ping")
                .to_string();
            serialize_wire(MachinePingResponse::pong(
                machine_id.to_string(),
                request_id,
            ))
        }
        "machine/status" => execute_machine_status(service, machine_id, caller, params, None).await,
        control @ ("session/terminate" | "session/edit-and-resend" | "session/queue-operation") => {
            let (control, params) = (control.to_string(), params.clone());
            tokio::task::spawn_blocking(move || {
                service.verified_session_control(&caller, &workspace_id, &control, params)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        }
        "machine/acp-binary-status" => {
            let agent_type = params
                .get("agentType")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if agent_type.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.agentType",
                ));
            }
            let include_runtime_update =
                params.get("includeRuntimeUpdate").and_then(Value::as_bool) == Some(true);
            let agent_owned = agent_type.clone();
            let res = tokio::task::spawn_blocking(move || {
                service.acp_binary_status(&caller, &agent_owned)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            match res {
                Ok(status) => Ok(format_acp_binary_status_response(
                    machine_id,
                    &status,
                    include_runtime_update,
                )),
                Err(err) => serialize_wire(MachineAcpBinaryStatusResponse {
                    kind: "machine/acp-binary-status_response".to_string(),
                    machine_id: machine_id.to_string(),
                    agent_type,
                    success: false,
                    status: "not-installed".to_string(),
                    command: None,
                    platform_arch: None,
                    install_path: None,
                    version: None,
                    runtime_update: None,
                    current: None,
                    required: None,
                    error: Some(err.to_string()),
                }),
            }
        }
        "session/list-interactions"
        | "session/respond-interaction"
        | "session/hold-interaction" => {
            let sid = SessionId(extract_session_id(params, session_id_hint).ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId")
            })?);
            let command = match method {
                "session/respond-interaction" => lody_app::SessionInteractionCommand::Respond(
                    params.get("reply").cloned().ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "missing params.reply")
                    })?,
                ),
                "session/hold-interaction" => lody_app::SessionInteractionCommand::Hold(
                    params.get("hold").cloned().ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "missing params.hold")
                    })?,
                ),
                _ => lody_app::SessionInteractionCommand::List,
            };
            tokio::task::spawn_blocking(move || {
                service.session_interactions(&caller, &workspace_id, &sid, &command)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        }
        "session/live-status" => {
            let sid_str = extract_session_id(params, session_id_hint).ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId")
            })?;
            let include_activity = params
                .get("includeActivity")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let session_id = SessionId(sid_str.clone());
            let res = tokio::task::spawn_blocking(move || {
                service.session_live_status(&caller, &workspace_id, &session_id, include_activity)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            match res {
                Ok(live) => serialize_wire(SessionLiveStatusOkResponse::new(
                    machine_id.to_string(),
                    sid_str,
                    SessionLiveStateWire::from_status_str(&live.state),
                    live.observed_at_ms,
                    live.reason,
                    live.activity.map(SessionLiveActivityWire::from),
                )),
                Err(err) => serialize_wire(SessionLiveStatusErrResponse::new(
                    machine_id.to_string(),
                    sid_str,
                    err.to_string(),
                )),
            }
        }
        "session/dispatch-turn" => {
            let input_origin = match params.get("inputOrigin") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if matches!(s.as_str(), "human" | "agent") => {
                    Some(s.clone())
                }
                Some(_) => {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "params.inputOrigin must be 'human' or 'agent'",
                    ));
                }
            };
            let (sid_str, turn) =
                match parse_dispatch_turn_payload_with_hint(params, session_id_hint) {
                    Ok(parsed) => parsed,
                    Err((sid, tid, err)) => {
                        return serialize_wire(SessionDispatchTurnResponse::err(sid, tid, err));
                    }
                };
            let user_turn_id = turn.turn_id.clone();
            let session_id = SessionId(sid_str.clone());
            let res = tokio::task::spawn_blocking(move || {
                service.dispatch_session_turn_with_origin(
                    &caller,
                    &workspace_id,
                    &session_id,
                    turn,
                    input_origin.as_deref(),
                )
            })
            .await;
            let resp = match res {
                Ok(Ok(disposition)) => SessionDispatchTurnResponse::with_disposition(
                    sid_str,
                    user_turn_id,
                    disposition,
                ),
                Ok(Err(err)) => {
                    SessionDispatchTurnResponse::err(sid_str, user_turn_id, err.to_string())
                }
                Err(err) => {
                    SessionDispatchTurnResponse::err(sid_str, user_turn_id, err.to_string())
                }
            };
            serialize_wire(resp)
        }
        "session/cancel" => {
            let sid_str = extract_session_id(params, session_id_hint).ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId")
            })?;
            let parsed = parse_cancel_session_params(params)?;
            let cmd = AppCommand::CancelSession {
                workspace_id,
                session_id: SessionId(sid_str.clone()),
                turn_id: parsed.turn_id,
                subagent_task_id: parsed.subagent_task_id,
                cancel_id: parsed.cancel_id,
                pause_inbox: parsed.pause_inbox,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd))
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
            match res {
                Ok(_) => serialize_wire(SessionCancelResponse::ok(sid_str)),
                Err(err) => serialize_wire(SessionCancelResponse::err(sid_str, err.to_string())),
            }
        }
        "session/steer" => {
            execute_session_steer(service, caller, workspace_id, session_id_hint, params).await
        }
        "session/get-active-invocation-context" => {
            if workspace_id.0.trim().is_empty() || workspace_id.0.trim() == "*" {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "workspaceId must be an explicit non-wildcard workspace",
                ));
            }
            let sid_str = extract_session_id(params, session_id_hint).ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId")
            })?;
            let session_id = SessionId(sid_str.clone());
            let ws_for_task = workspace_id.clone();
            let sid_for_task = session_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                service.active_invocation_context(&caller, &ws_for_task, &sid_for_task)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            let resp = match res {
                Some(ctx) => lody_wire::SessionActiveInvocationContextResponse::active(
                    sid_str,
                    ctx.requester_user_id,
                    ctx.source_turn_id,
                    ctx.input_config,
                    ctx.notification_origin_turn_ids,
                ),
                None => lody_wire::SessionActiveInvocationContextResponse::inactive(sid_str),
            };
            serialize_wire(resp)
        }
        "machine/agent-config" => {
            if session_id_hint.is_some() {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "agent session principal cannot invoke machine/agent-config",
                ));
            }
            let params_owned = params.clone();
            let outcome = tokio::task::spawn_blocking(move || {
                service.control_machine_agent_config(&caller, &workspace_id, params_owned)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            serialize_wire(MachineAgentConfigRpcResult::operation(outcome))
        }
        "ios-simulator/control"
        | "ios-simulator/agent-control"
        | "android-emulator/control"
        | "android-emulator/agent-control" => {
            if workspace_id.0.trim().is_empty() || workspace_id.0.trim() == "*" {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "workspaceId must be an explicit non-wildcard workspace",
                ));
            }
            let is_android = method.starts_with("android-emulator/");
            let from_agent = method.ends_with("/agent-control");
            let sid = extract_session_id(params, session_id_hint).ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "missing params.sessionId")
            })?;
            if let Some(hint) = session_id_hint
                && hint != sid
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "sessionId mismatch against bound session",
                ));
            }
            let params_owned = params.clone();
            tokio::task::spawn_blocking(move || {
                let path = lody_app::DevicePreviewCallerPath::Local { from_agent };
                if is_android {
                    service.android_emulator_control(&caller, &workspace_id, params_owned, path)
                } else {
                    service.ios_simulator_control(&caller, &workspace_id, params_owned, path)
                }
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported machine-rpc method '{other}'"),
        )),
    }
}
