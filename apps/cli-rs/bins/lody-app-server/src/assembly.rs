use crate::auth::{DesktopHostCoordinator, TokenRegistry};
use crate::cas::CasStore;
use crate::ports::{
    AgentRunnerPort, AppServerPorts, DefaultHostControlPort, RemoteDesktopHostBridge,
    is_loopback_host,
};
use crate::queue::{OutboundQueueConfig, ReplayRegistry};
use crate::router::{AppServerState, ShutdownCoordinator};
use async_trait::async_trait;
use lody_agent::{
    ManagedArtifactInstaller, SorbetControlPort, StdioAcpLauncher, UnavailableSorbetControl,
};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, RemoteE2eeRpcEnvelope, VerifiedPrincipal,
};
use lody_app_protocol::{
    CAS_BYPASS_THRESHOLD_BYTES, FileResolveLocalParams, FileResolveLocalResult, MachineRpcParams,
    MachineRpcResult, McpCallToolParams, McpCallToolResult, McpListToolsParams, McpListToolsResult,
    McpToolDescriptor, PreviewEndpointInfo, PreviewEndpointReportParams,
    PreviewEndpointReportResult, PreviewEndpointRevokeParams, PreviewEndpointRevokeResult,
    PreviewEndpointStatusParams, PreviewEndpointStatusResult, SessionCallToolParams,
    SessionCallToolResult,
};
use lody_client::today::{TodayCommand, TodayManager};
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientEvent, ClientHostBridge, ClientReply, ClientStartConfig,
    ExternalDocBridgePort, LodyClientPort, LodyClientRuntime, LoroE2eeRuntimeEngine,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, E2eeControlPort,
    LodyControlBackend, OFFICIAL_CLOUD_SERVER_ID, ServerId, ServerProfile, StreamsTokenPort,
    WellKnownDiscoveryDoc,
};
use lody_engine::{
    EngineScheduleRepo, FlockProjectStore, LoroEngineHub, RepoEngineClient, RoostHistoryStore,
};
use lody_env::HostEnv;
use lody_ports::{
    AutomationSandboxPort, AutomationStorePort, ClockPort, DataPlaneSyncPort,
    GithubPollerClientPort, IdGeneratorPort, LoroPendingUserTurn, MachineAccessCheck,
    MachineAccessDecision, MachineId, MachineIdentityPort, ManagedArtifactSource, PortError,
    PortErrorKind, PortResult, PrPollerStorePort, PreviewCandidateRecord, ScheduleLedgerPort,
    ScheduleRepoPort, SessionId, StorageLeaseMode, StorageLeasePort, StreamsSyncToken, UserId,
    WorkspaceId, WorkspaceSecurityMode,
};
use lody_runtime::{
    DaemonDependencies, DaemonRuntime, E2eeWorkspaceTrustPort, HttpGithubPollerClient,
    PortablePtyManager, UnavailableE2eeWorkspaceTrust,
};
use lody_sandbox::QuickJsAutomationSandbox;
use lody_sqlite::{
    FileStorageLease, LocalMachineIdentityStore, MachineIdentityConfig, SqliteAutomationStore,
    SqliteDataLayout, SqlitePrPollerStore, SqliteScheduleLedgerStore, SqliteStore,
};
use lody_worktree::{GitWorktreeManager, LocalTurnDiffStore};
use loro_e2ee::{E2eeBackend, E2eeStore, LedgerVerifier, SqliteE2eeStore};
use loro_repo_client::loro_repo_types::{ClientEnvelope, KeyringSecretEnvelope, ServerMessage};
use loro_repo_client::{ClientError, ClientOptions, RepoClient, RepoTransport};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, broadcast};

/// `DesktopHost`-exclusive control-plane methods for toggling the local `lody-daemon` subsystem.
pub const METHOD_AGENT_SUBSYSTEM_ENABLE: &str = "agentSubsystem/enable";
pub const METHOD_AGENT_SUBSYSTEM_DISABLE: &str = "agentSubsystem/disable";
pub const METHOD_AGENT_SUBSYSTEM_STATUS: &str = "agentSubsystem/status";

/// Returns `true` when `method` is one of the `DesktopHost`-exclusive `agentSubsystem/*` RPCs.
pub fn is_desktop_host_agent_subsystem_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_AGENT_SUBSYSTEM_ENABLE
            | METHOD_AGENT_SUBSYSTEM_DISABLE
            | METHOD_AGENT_SUBSYSTEM_STATUS
    )
}

/// `agentSubsystem/enable` parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubsystemEnableParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only_offline: Option<bool>,
}

/// `agentSubsystem/disable` parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubsystemDisableParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drain_timeout_ms: Option<u64>,
}

/// `agentSubsystem/enable`, `agentSubsystem/disable`, and `agentSubsystem/status` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubsystemStatusResult {
    pub enabled: bool,
    pub state: String,
    pub connection_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    pub sorbet_mirror_active: bool,
    pub e2ee_gateway_active: bool,
    #[serde(default)]
    pub active_agent_turns: u32,
}

struct ActiveDaemonEntry {
    runtime: Option<Arc<DaemonRuntime>>,
    sorbet_mirror_active: bool,
    machine_id: Option<String>,
}

/// Asynchronous factory building and starting a live [`DaemonRuntime`] instance when
/// `agentSubsystem/enable` is invoked.
#[async_trait]
pub trait DaemonSubsystemFactory: Send + Sync {
    /// Constructs and starts the [`DaemonRuntime`] along with whether Sorbet store mirroring started.
    async fn start_daemon(&self) -> PortResult<(Arc<DaemonRuntime>, bool)>;
}

/// Configuration for building a real [`DaemonRuntime`] inside `lody-app-server`.
pub struct DaemonSubsystemConfig {
    pub data_dir: PathBuf,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
    pub storage_lease_mode: StorageLeaseMode,
    pub use_storage_lease: bool,
    pub in_memory_hub: Option<Arc<LoroEngineHub>>,
    pub sorbet_control: Option<Arc<dyn SorbetControlPort>>,
    pub e2ee_trust: Option<Arc<dyn E2eeWorkspaceTrustPort>>,
    pub e2ee_remote_control_enabled: bool,
    pub mirror_workspaces: Vec<WorkspaceId>,
}

impl DaemonSubsystemConfig {
    /// Creates a production-ready daemon subsystem config rooted at `data_dir`.
    pub fn new(
        data_dir: PathBuf,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        Self {
            data_dir,
            clock,
            ids,
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            use_storage_lease: true,
            in_memory_hub: None,
            sorbet_control: None,
            e2ee_trust: None,
            e2ee_remote_control_enabled: true,
            mirror_workspaces: Vec::new(),
        }
    }
}

/// Default [`DaemonSubsystemFactory`] assembling real `DaemonRuntime`, `LoroEngineHub`,
/// SQLite stores, `E2eeRemoteRpcGateway`, `sorbet/*` bridge, and `DaemonStoreMirrorSink`.
pub struct LocalDaemonSubsystemFactory {
    config: DaemonSubsystemConfig,
}

impl LocalDaemonSubsystemFactory {
    /// Creates a new factory from `config`.
    pub fn new(config: DaemonSubsystemConfig) -> Self {
        Self { config }
    }
}

#[async_trait]
impl DaemonSubsystemFactory for LocalDaemonSubsystemFactory {
    async fn start_daemon(&self) -> PortResult<(Arc<DaemonRuntime>, bool)> {
        std::fs::create_dir_all(&self.config.data_dir).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!(
                    "failed to create daemon data dir {}: {e}",
                    self.config.data_dir.display()
                ),
                e,
            )
        })?;

        let host_env = HostEnv::from_process()
            .or_else(|_| {
                let data_str = self.config.data_dir.to_string_lossy().into_owned();
                HostEnv::from_lookup(|key| match key {
                    lody_env::keys::LODY_DATA_DIR | lody_env::keys::HOME => Some(data_str.clone()),
                    lody_env::keys::USER => Some("lody".to_string()),
                    _ => None,
                })
            })
            .map_err(|e| PortError::new(PortErrorKind::Internal, e))?;

        let lease_mode = self.config.storage_lease_mode;
        let storage_lease = if self.config.use_storage_lease {
            let locks_dir = host_env.locks_dir(&self.config.data_dir);
            let wait_timeout = match lease_mode {
                StorageLeaseMode::OnlineHost => Duration::from_secs(10),
                StorageLeaseMode::StorageOnly => Duration::from_secs(5),
            };
            Some(Arc::new(FileStorageLease::acquire(
                &locks_dir,
                lease_mode,
                wait_timeout,
                self.config.clock.as_ref(),
            )?) as Arc<dyn StorageLeasePort>)
        } else {
            None
        };

        let identity_store = Arc::new(
            LocalMachineIdentityStore::new(MachineIdentityConfig {
                data_dir: self.config.data_dir.clone(),
                is_default_data_dir: false,
                namespace: host_env.platform.namespace().to_string(),
                user_identity: host_env.user_identity.clone(),
                state_anchor_dir: host_env.state_anchor_dir.clone(),
                platform: HostEnv::os_platform_tag(),
            })
            .with_clock(Arc::clone(&self.config.clock)),
        );
        let machine_id = match &self.config.in_memory_hub {
            Some(hub) => hub.machine_id().clone(),
            None => identity_store.get_or_create_machine_id()?,
        };

        let artifact_source = match &host_env.runtime_base_url_override {
            Some(url) => ManagedArtifactSource::Mirror {
                base_url: url.clone(),
            },
            None => ManagedArtifactSource::PublicDefault {
                base_url: "https://api.lody.ai".to_string(),
            },
        };
        let repos_root = self.config.data_dir.join("repos");
        let runtimes_root = self.config.data_dir.join("agent-binaries");
        let default_cwd = self.config.data_dir.clone();
        let shell_command = host_env.shell_command();
        let current_exe = std::env::current_exe().ok();
        let env_for_agents = host_env.clone();
        let env_for_terminals = host_env.clone();

        let diff_store = Arc::new(LocalTurnDiffStore::new(&self.config.data_dir));
        let layout = SqliteDataLayout::with_machine_id(&self.config.data_dir, machine_id.0.clone());
        let schedule_ledger = Arc::new(SqliteScheduleLedgerStore::open(&layout.schedules_db())?)
            as Arc<dyn ScheduleLedgerPort>;
        let automation_store =
            Arc::new(SqliteAutomationStore::new(layout.clone())) as Arc<dyn AutomationStorePort>;
        let automation_sandbox = Arc::new(
            QuickJsAutomationSandbox::default().with_clock(Arc::clone(&self.config.clock)),
        ) as Arc<dyn AutomationSandboxPort>;
        let pr_poller_store = Arc::new(SqlitePrPollerStore::open(layout.pr_poller_db())?)
            as Arc<dyn PrPollerStorePort>;
        let sqlite = Arc::new(SqliteStore::open(layout)?);
        let engine_hub = match &self.config.in_memory_hub {
            Some(hub) => Arc::clone(hub),
            None => LoroEngineHub::open_dir(&self.config.data_dir, machine_id.clone())?,
        };

        let sorbet_control = self
            .config
            .sorbet_control
            .clone()
            .unwrap_or_else(|| Arc::new(UnavailableSorbetControl));
        let e2ee_trust = self
            .config
            .e2ee_trust
            .clone()
            .unwrap_or_else(|| Arc::new(UnavailableE2eeWorkspaceTrust));

        let runtime = DaemonRuntime::new(DaemonDependencies {
            machine_id,
            identity: identity_store,
            default_cwd,
            shell_command,
            agent_env_builder: Arc::new(move |cmd| {
                env_for_agents.agent_spawn_env(cmd, current_exe.as_deref())
            }),
            terminal_env_builder: Arc::new(move |sid| {
                env_for_terminals.sanitized_terminal_env(sid)
            }),
            storage_lease_mode: lease_mode,
            storage_lease,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&engine_hub))),
            history: Arc::new(RoostHistoryStore::new(Arc::clone(&engine_hub))),
            inbox: sqlite,
            projects: Arc::new(FlockProjectStore::local(Arc::clone(&engine_hub))),
            schedule_repo: Arc::new(EngineScheduleRepo::new(Arc::clone(&engine_hub)))
                as Arc<dyn ScheduleRepoPort>,
            schedule_ledger,
            automation_store,
            automation_sandbox,
            pr_poller_store,
            github_poller: Arc::new(
                HttpGithubPollerClient::default()
                    .with_proxy_url(host_env.https_proxy.clone())
                    .with_clock(Arc::clone(&self.config.clock)),
            ) as Arc<dyn GithubPollerClientPort>,
            diff_store,
            artifacts: Arc::new(
                ManagedArtifactInstaller::with_install_root(artifact_source, runtimes_root)
                    .with_proxy_url(host_env.https_proxy.clone())
                    .with_effects(Arc::clone(&self.config.clock), Arc::clone(&self.config.ids)),
            ),
            acp: Arc::new(StdioAcpLauncher::new(host_env.max_concurrent_acp_starts)),
            pty: Arc::new(PortablePtyManager::new()),
            worktree: Arc::new(GitWorktreeManager::new(repos_root)),
            backend: None,
            clock: Arc::clone(&self.config.clock),
            ids: Arc::clone(&self.config.ids),
        })
        .with_data_dir(self.config.data_dir.clone())
        .with_data_plane(Arc::clone(&engine_hub) as Arc<dyn DataPlaneSyncPort>)
        .with_sorbet_control(sorbet_control)
        .with_e2ee_trust(e2ee_trust)
        .with_e2ee_remote_control(self.config.e2ee_remote_control_enabled);

        for ws in &self.config.mirror_workspaces {
            runtime.store_mirror_sink().register_workspace(ws.clone());
        }

        let sorbet_mirror_active = match runtime.start_sorbet_store_mirror().await {
            Ok(()) => true,
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => false,
            Err(err) => return Err(err),
        };

        Ok((Arc::new(runtime), sorbet_mirror_active))
    }
}

/// Manages in-place enable/disable/status transitions of the `lody-daemon` subsystem
/// (`Run local agent` switch) without interrupting `UiClient` sync or browsing.
pub struct AgentSubsystemController {
    enabled: AtomicBool,
    active_slot: RwLock<Option<ActiveDaemonEntry>>,
    factory: Option<Arc<dyn DaemonSubsystemFactory>>,
    transition_lock: AsyncMutex<()>,
    test_active_turns: AtomicU32,
}

impl AgentSubsystemController {
    /// Creates a stub controller for lightweight port-injected servers without a full `DaemonRuntime`.
    pub fn stub(initial_enabled: bool) -> Self {
        let entry = if initial_enabled {
            Some(ActiveDaemonEntry {
                runtime: None,
                sorbet_mirror_active: false,
                machine_id: None,
            })
        } else {
            None
        };
        Self {
            enabled: AtomicBool::new(initial_enabled),
            active_slot: RwLock::new(entry),
            factory: None,
            transition_lock: AsyncMutex::new(()),
            test_active_turns: AtomicU32::new(0),
        }
    }

    /// Creates a controller backed by `factory` in disabled state until `enable` is invoked.
    pub fn with_factory(factory: Arc<dyn DaemonSubsystemFactory>) -> Self {
        Self {
            enabled: AtomicBool::new(false),
            active_slot: RwLock::new(None),
            factory: Some(factory),
            transition_lock: AsyncMutex::new(()),
            test_active_turns: AtomicU32::new(0),
        }
    }

    /// Sets an explicit active-turn count for deterministic shutdown/busy E2E verification.
    #[doc(hidden)]
    pub fn set_test_active_agent_turns(&self, count: u32) {
        self.test_active_turns.store(count, Ordering::SeqCst);
    }

    /// Returns the live number of running agent turns across `DaemonRuntime` and any test override.
    pub async fn active_agent_turns(&self) -> u32 {
        let runtime_turns = match self.active_runtime() {
            Some(runtime) => runtime.active_agent_turns().await,
            None => 0,
        };
        runtime_turns.saturating_add(self.test_active_turns.load(Ordering::SeqCst))
    }

    /// Returns `true` when `agentSubsystem` is currently enabled.
    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    /// Returns the active [`DaemonRuntime`] if enabled and backed by a live daemon factory.
    pub fn active_runtime(&self) -> Option<Arc<DaemonRuntime>> {
        if !self.is_enabled() {
            return None;
        }
        self.active_slot
            .read()
            .as_ref()
            .and_then(|entry| entry.runtime.as_ref().map(Arc::clone))
    }

    /// Enables the local `lody-daemon` subsystem in-place (idempotent if already enabled).
    pub async fn enable(
        &self,
        _params: AgentSubsystemEnableParams,
        epoch: u64,
    ) -> PortResult<AgentSubsystemStatusResult> {
        let _guard = self.transition_lock.lock().await;
        if self.enabled.load(Ordering::SeqCst) {
            let active_turns = self.active_agent_turns().await;
            return self.status_snapshot(epoch, active_turns);
        }

        let entry = match &self.factory {
            Some(factory) => {
                let (runtime, sorbet_mirror_active) = factory.start_daemon().await?;
                let machine_id = runtime
                    .query_async(
                        &VerifiedPrincipal::LocalHost {
                            caller_pid: None,
                            account_id: None,
                        },
                        AppQuery::DaemonStatus,
                    )
                    .await
                    .ok()
                    .and_then(|resp| match resp {
                        AppResponse::DaemonStatus(view) => Some(view.machine_id.0),
                        _ => None,
                    });
                ActiveDaemonEntry {
                    runtime: Some(runtime),
                    sorbet_mirror_active,
                    machine_id,
                }
            }
            None => ActiveDaemonEntry {
                runtime: None,
                sorbet_mirror_active: false,
                machine_id: None,
            },
        };

        *self.active_slot.write() = Some(entry);
        self.enabled.store(true, Ordering::SeqCst);
        let active_turns = self.active_agent_turns().await;
        self.status_snapshot(epoch, active_turns)
    }

    /// Disables and drains the local `lody-daemon` subsystem in-place without affecting `UiClient`.
    pub async fn disable(
        &self,
        _params: AgentSubsystemDisableParams,
        epoch: u64,
    ) -> PortResult<AgentSubsystemStatusResult> {
        let _guard = self.transition_lock.lock().await;
        self.enabled.store(false, Ordering::SeqCst);
        let old = self.active_slot.write().take();
        if let Some(entry) = old
            && let Some(runtime) = entry.runtime
        {
            runtime.shutdown().await;
        }
        let active_turns = self.active_agent_turns().await;
        self.status_snapshot(epoch, active_turns)
    }

    /// Queries the current `agentSubsystem` status.
    pub async fn status(&self, epoch: u64) -> PortResult<AgentSubsystemStatusResult> {
        let active_turns = self.active_agent_turns().await;
        self.status_snapshot(epoch, active_turns)
    }

    /// Executes a signed T10 `RemoteE2eeRpcEnvelope` (`sorbet/*` + `rpc-secret v2`) through the
    /// active `DaemonRuntime`'s `E2eeRemoteRpcGateway`.
    pub async fn execute_remote_e2ee_rpc(
        &self,
        envelope: RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        let runtime = self.active_runtime().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; local daemon unavailable for remote E2EE RPC",
            )
        })?;
        runtime.execute_remote_e2ee_rpc_async(envelope).await
    }

    /// Shuts down any active `DaemonRuntime` cleanly during server teardown.
    pub async fn shutdown(&self) {
        drop(
            self.disable(AgentSubsystemDisableParams::default(), 0)
                .await,
        );
    }

    fn status_snapshot(
        &self,
        epoch: u64,
        active_agent_turns: u32,
    ) -> PortResult<AgentSubsystemStatusResult> {
        let enabled = self.enabled.load(Ordering::SeqCst);
        let guard = self.active_slot.read();
        let (machine_id, sorbet_mirror_active, e2ee_gateway_active) = match guard.as_ref() {
            Some(entry) if enabled => (
                entry.machine_id.clone(),
                entry.sorbet_mirror_active,
                entry.runtime.is_some(),
            ),
            _ => (None, false, false),
        };
        Ok(AgentSubsystemStatusResult {
            enabled,
            state: if enabled {
                "running".to_string()
            } else {
                "stopped".to_string()
            },
            connection_epoch: epoch,
            machine_id,
            sorbet_mirror_active,
            e2ee_gateway_active,
            active_agent_turns,
        })
    }
}

/// [`AgentRunnerPort`] backed by the live [`AgentSubsystemController`] and [`DaemonRuntime`].
///
/// Fails closed with `PortErrorKind::Unavailable` (`-32005`) whenever `agentSubsystem` is disabled.
pub struct DaemonAgentRunnerPort {
    controller: Arc<AgentSubsystemController>,
    workspace_root: PathBuf,
    preview_endpoints: Mutex<HashMap<(String, String), Vec<PreviewEndpointInfo>>>,
    next_endpoint_id: AtomicU64,
}

impl DaemonAgentRunnerPort {
    /// Creates a new [`DaemonAgentRunnerPort`] bound to `controller` and `workspace_root`.
    pub fn new(controller: Arc<AgentSubsystemController>, workspace_root: PathBuf) -> Self {
        Self {
            controller,
            workspace_root,
            preview_endpoints: Mutex::new(HashMap::new()),
            next_endpoint_id: AtomicU64::new(1),
        }
    }

    fn require_runtime(&self) -> PortResult<Arc<DaemonRuntime>> {
        self.controller.active_runtime().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; AgentRunner access unavailable",
            )
        })
    }

    fn local_caller() -> VerifiedPrincipal {
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: None,
        }
    }
}

fn require_non_empty_str<'a>(val: &'a Value, key: &str) -> PortResult<&'a str> {
    val.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, format!("missing {key}")))
}

fn parse_turn_from_machine_rpc(params: &Value) -> PortResult<(SessionId, LoroPendingUserTurn)> {
    let sid = require_non_empty_str(params, "sessionId")?.to_string();
    let tid = require_non_empty_str(params, "userTurnId")?.to_string();
    let input_cfg = params
        .get("inputConfig")
        .and_then(Value::as_object)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing inputConfig"))?;
    let prompt = input_cfg
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let input_blocks = input_cfg
        .get("inputBlocks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok((
        SessionId(sid),
        LoroPendingUserTurn {
            turn_id: tid,
            user_id: params
                .get("userId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            prompt,
            input_blocks,
            cli_type: input_cfg
                .get("cliType")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            agent_type: input_cfg
                .get("agentType")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            mode_id: input_cfg
                .get("modeId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            model_id: input_cfg
                .get("modelId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        },
    ))
}

#[async_trait]
impl AgentRunnerPort for DaemonAgentRunnerPort {
    async fn machine_rpc(&self, params: MachineRpcParams) -> PortResult<MachineRpcResult> {
        let runtime = self.require_runtime()?;
        let caller = Self::local_caller();
        let status_view = match runtime.query_async(&caller, AppQuery::DaemonStatus).await? {
            AppResponse::DaemonStatus(v) => v,
            _ => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "unexpected response to DaemonStatus query",
                ));
            }
        };
        let machine_id = status_view.machine_id.0;
        if let Some(req_mid) = params
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && req_mid != machine_id
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "machine_id_mismatch",
            ));
        }

        let ws_id = WorkspaceId(
            params
                .workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("local")
                .to_string(),
        );

        let data = match params.method.trim() {
            "machine/ping" => {
                let request_id = params
                    .params
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("ping");
                json!({
                    "kind": "machine/ping_response",
                    "machineId": machine_id,
                    "requestId": request_id,
                    "ok": true,
                })
            }
            "machine/status" => {
                json!({
                    "kind": "machine/status_response",
                    "machineId": machine_id,
                    "connected": status_view.connected,
                    "capabilities": status_view.capabilities,
                    "ok": true,
                })
            }
            "session/live-status" => {
                let sid_str = params
                    .session_id
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        params
                            .params
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                    })
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "missing sessionId")
                    })?;
                let include_activity = params
                    .params
                    .get("includeActivity")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let live = runtime.session_live_status(
                    &caller,
                    &ws_id,
                    &SessionId(sid_str.to_string()),
                    include_activity,
                )?;
                json!({
                    "kind": "session/live-status_response",
                    "machineId": machine_id,
                    "sessionId": sid_str,
                    "state": live.state,
                    "observedAtMs": live.observed_at_ms,
                    "reason": live.reason,
                    "activity": live.activity,
                })
            }
            "session/dispatch-turn" => {
                let (sid, turn) = parse_turn_from_machine_rpc(&params.params)?;
                let turn_id = turn.turn_id.clone();
                let disposition = runtime.dispatch_session_turn(&caller, &ws_id, &sid, turn)?;
                json!({
                    "kind": "session/dispatch-turn_response",
                    "sessionId": sid.0,
                    "userTurnId": turn_id,
                    "accepted": true,
                    "disposition": disposition,
                })
            }
            "session/cancel" => {
                let sid_str = params
                    .session_id
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| params.params.get("sessionId").and_then(Value::as_str))
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::InvalidInput, "missing sessionId")
                    })?;
                let pause_inbox = params
                    .params
                    .get("pauseInbox")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                drop(
                    runtime
                        .execute_async(
                            &caller,
                            AppCommand::CancelSession {
                                workspace_id: ws_id,
                                session_id: SessionId(sid_str.to_string()),
                                pause_inbox,
                            },
                        )
                        .await?,
                );
                json!({
                    "kind": "session/cancel_response",
                    "sessionId": sid_str,
                    "ok": true,
                })
            }
            "machine/acp-binary-status" => {
                let agent_type = require_non_empty_str(&params.params, "agentType")?;
                let st = runtime.acp_binary_status(&caller, agent_type)?;
                serde_json::to_value(st)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            }
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("unsupported machine/rpc method '{other}'"),
                ));
            }
        };

        Ok(MachineRpcResult { ok: true, data })
    }

    async fn mcp_list_tools(&self, _params: McpListToolsParams) -> PortResult<McpListToolsResult> {
        let _runtime = self.require_runtime()?;
        Ok(McpListToolsResult {
            tools: vec![
                McpToolDescriptor {
                    name: "lody_today".to_string(),
                    description: "Read or search workspace Today notes".to_string(),
                    input_schema: json!({ "type": "object" }),
                },
                McpToolDescriptor {
                    name: "lody_catalog".to_string(),
                    description:
                        "Inspect workspace catalog entries (projects, machines, schedules)"
                            .to_string(),
                    input_schema: json!({
                        "type": "object",
                        "properties": {
                            "action": { "type": "string", "enum": ["projects", "machines", "schedules"] }
                        },
                        "required": ["action"]
                    }),
                },
                McpToolDescriptor {
                    name: "lody_session_status_many".to_string(),
                    description: "Inspect live execution state for one or more sessions"
                        .to_string(),
                    input_schema: json!({
                        "type": "object",
                        "properties": {
                            "sessionIds": { "type": "array", "items": { "type": "string" } }
                        },
                        "required": ["sessionIds"]
                    }),
                },
                McpToolDescriptor {
                    name: "lody_session_history".to_string(),
                    description: "Read visible turns from a session".to_string(),
                    input_schema: json!({
                        "type": "object",
                        "properties": { "sessionId": { "type": "string" } }
                    }),
                },
            ],
        })
    }

    async fn mcp_call_tool(&self, params: McpCallToolParams) -> PortResult<McpCallToolResult> {
        let runtime = self.require_runtime()?;
        let ws_id = WorkspaceId(
            params
                .workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("local")
                .to_string(),
        );
        let session_id = SessionId(
            params
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("unknown")
                .to_string(),
        );
        let caller = Self::local_caller();

        let (is_error, content) = match params.tool_name.as_str() {
            "lody_catalog" => {
                let action = params
                    .arguments
                    .get("action")
                    .and_then(Value::as_str)
                    .unwrap_or("machines");
                match action {
                    "machines" => {
                        let status = runtime.query_async(&caller, AppQuery::DaemonStatus).await?;
                        let mid = match status {
                            AppResponse::DaemonStatus(v) => v.machine_id.0,
                            _ => "local".to_string(),
                        };
                        (
                            false,
                            json!({ "machines": [{ "machineId": mid, "state": "online" }] }),
                        )
                    }
                    "schedules" => {
                        match runtime
                            .query_async(
                                &caller,
                                AppQuery::ListSchedules {
                                    workspace_id: ws_id,
                                    invoking_session_id: Some(session_id),
                                    filter_query: None,
                                    limit: 30,
                                    offset: 0,
                                },
                            )
                            .await
                        {
                            Ok(AppResponse::SchedulesListed { schedules }) => {
                                (false, json!({ "schedules": schedules }))
                            }
                            Ok(_) => (true, json!({ "error": "unexpected query response" })),
                            Err(err) => (true, json!({ "error": err.message })),
                        }
                    }
                    _ => match runtime.query_async(&caller, AppQuery::ListProjects).await {
                        Ok(AppResponse::ProjectsListed { projects }) => {
                            (false, json!({ "projects": projects }))
                        }
                        Ok(_) => (true, json!({ "error": "unexpected query response" })),
                        Err(err) => (true, json!({ "error": err.message })),
                    },
                }
            }
            "lody_session_status_many" => {
                let ids: Vec<SessionId> = params
                    .arguments
                    .get("sessionIds")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(|s| SessionId(s.to_string()))
                            .collect()
                    })
                    .unwrap_or_else(|| vec![session_id]);
                match runtime
                    .query_async(
                        &caller,
                        AppQuery::GetSessionStatuses {
                            workspace_id: ws_id,
                            session_ids: ids,
                        },
                    )
                    .await
                {
                    Ok(AppResponse::SessionStatuses { statuses }) => {
                        (false, json!({ "items": statuses }))
                    }
                    Ok(_) => (true, json!({ "error": "unexpected query response" })),
                    Err(err) => (true, json!({ "error": err.message })),
                }
            }
            "lody_session_history" => {
                let target_sid = params
                    .arguments
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| SessionId(s.to_string()))
                    .unwrap_or(session_id);
                match runtime
                    .query_async(
                        &caller,
                        AppQuery::GetSessionHistory {
                            workspace_id: ws_id,
                            session_id: target_sid.clone(),
                        },
                    )
                    .await
                {
                    Ok(AppResponse::SessionHistory { turns }) => {
                        (false, json!({ "sessionId": target_sid.0, "turns": turns }))
                    }
                    Ok(_) => (true, json!({ "error": "unexpected query response" })),
                    Err(err) => (true, json!({ "error": err.message })),
                }
            }
            "lody_today" => (
                false,
                json!({
                    "workspaceId": ws_id.0,
                    "sessionId": session_id.0,
                    "arguments": params.arguments,
                }),
            ),
            other => (
                true,
                json!({ "error": format!("unknown MCP tool '{other}'") }),
            ),
        };

        Ok(McpCallToolResult { is_error, content })
    }

    async fn session_call_tool(
        &self,
        params: SessionCallToolParams,
    ) -> PortResult<SessionCallToolResult> {
        let runtime = self.require_runtime()?;
        let caller = Self::local_caller();
        let statuses = runtime
            .query_async(
                &caller,
                AppQuery::GetSessionStatuses {
                    workspace_id: WorkspaceId(params.workspace_id.clone()),
                    session_ids: vec![SessionId(params.session_id.clone())],
                },
            )
            .await;
        let known_status = match statuses {
            Ok(AppResponse::SessionStatuses { statuses }) => statuses.into_iter().next(),
            _ => None,
        };
        Ok(SessionCallToolResult {
            ok: true,
            output: json!({
                "workspaceId": params.workspace_id,
                "sessionId": params.session_id,
                "turnId": params.turn_id,
                "toolName": params.tool_name,
                "arguments": params.arguments,
                "sessionKnown": known_status.is_some(),
            }),
        })
    }

    async fn file_resolve_local(
        &self,
        params: FileResolveLocalParams,
    ) -> PortResult<FileResolveLocalResult> {
        let _runtime = self.require_runtime()?;
        let rel = Path::new(&params.path);
        if rel.is_absolute()
            || rel
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "file/resolve-local rejects absolute paths and parent traversal",
            ));
        }
        let candidate = self.workspace_root.join(rel);
        let root_canon = std::fs::canonicalize(&self.workspace_root).ok();
        if let (Some(root_c), Ok(cand_c)) = (&root_canon, std::fs::canonicalize(&candidate))
            && !cand_c.starts_with(root_c)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "file/resolve-local rejects symlink escaping workspace root",
            ));
        }
        let meta = std::fs::metadata(&candidate).ok();
        Ok(FileResolveLocalResult {
            resolved_path: candidate.to_string_lossy().into_owned(),
            exists: meta.as_ref().is_some_and(std::fs::Metadata::is_file),
            size_bytes: meta.as_ref().map(std::fs::Metadata::len),
            mime_type: None,
        })
    }

    async fn preview_endpoint_report(
        &self,
        params: PreviewEndpointReportParams,
    ) -> PortResult<PreviewEndpointReportResult> {
        let runtime = self.require_runtime()?;
        if params.protocol != "http" && params.protocol != "https" {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("invalid_protocol".to_string()),
            });
        }
        if params.host.trim().is_empty() || !is_loopback_host(&params.host) {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("host_not_loopback".to_string()),
            });
        }
        if params.port == 0 {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("invalid_port".to_string()),
            });
        }

        let seq = self.next_endpoint_id.fetch_add(1, Ordering::SeqCst);
        let endpoint_id = format!("prev-{seq}");
        let path_suffix = params.path.clone().unwrap_or_else(|| "/".to_string());
        let preview_url = format!(
            "{}://{}:{}{}",
            params.protocol, params.host, params.port, path_suffix
        );
        let now_ms = runtime.clock().now_epoch_ms().as_u64();
        let record = PreviewCandidateRecord {
            session_id: SessionId(params.session_id.clone()),
            protocol: params.protocol.clone(),
            host: params.host.clone(),
            port: params.port,
            path: params.path.clone(),
            dev_server_type: params.dev_server_type.clone(),
            command: None,
            cwd: None,
            pid: None,
            reported_at_ms: now_ms as i64,
        };
        let caller = Self::local_caller();
        drop(
            runtime
                .execute_async(
                    &caller,
                    AppCommand::ReportPreviewCandidate {
                        workspace_id: WorkspaceId(params.workspace_id.clone()),
                        candidate: record,
                    },
                )
                .await?,
        );

        let info = PreviewEndpointInfo {
            endpoint_id: endpoint_id.clone(),
            protocol: params.protocol,
            host: params.host,
            port: params.port,
            path: params.path,
        };
        self.preview_endpoints
            .lock()
            .entry((params.workspace_id, params.session_id))
            .or_default()
            .push(info);
        Ok(PreviewEndpointReportResult {
            accepted: true,
            endpoint_id: Some(endpoint_id),
            preview_url: Some(preview_url),
            reason: None,
        })
    }

    async fn preview_endpoint_status(
        &self,
        params: PreviewEndpointStatusParams,
    ) -> PortResult<PreviewEndpointStatusResult> {
        let _runtime = self.require_runtime()?;
        let guard = self.preview_endpoints.lock();
        let endpoints = guard
            .get(&(params.workspace_id, params.session_id))
            .cloned()
            .unwrap_or_default();
        Ok(PreviewEndpointStatusResult {
            active: !endpoints.is_empty(),
            endpoints,
        })
    }

    async fn preview_endpoint_revoke(
        &self,
        params: PreviewEndpointRevokeParams,
    ) -> PortResult<PreviewEndpointRevokeResult> {
        let _runtime = self.require_runtime()?;
        let mut guard = self.preview_endpoints.lock();
        let key = (params.workspace_id, params.session_id);
        let revoked = match params.endpoint_id {
            Some(target_id) => {
                if let Some(list) = guard.get_mut(&key) {
                    let before = list.len();
                    list.retain(|e| e.endpoint_id != target_id);
                    list.len() < before
                } else {
                    false
                }
            }
            None => guard.remove(&key).is_some(),
        };
        Ok(PreviewEndpointRevokeResult { revoked })
    }
}

struct LocalAuthAndAccess;

#[async_trait]
impl AuthAndAccessPort for LocalAuthAndAccess {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(None)
    }
}

struct LocalStreamsTokens;

#[async_trait]
impl StreamsTokenPort for LocalStreamsTokens {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("streams_tokens"))
    }
}

/// Default local-only [`LodyControlBackend`] used when no external connected backend is injected.
pub struct LocalAppServerControlBackend {
    profile: ServerProfile,
    auth: Box<dyn AuthAndAccessPort>,
    streams: Box<dyn StreamsTokenPort>,
    e2ee_control: Option<Box<dyn E2eeControlPort>>,
}

impl LocalAppServerControlBackend {
    /// Creates a local-only control backend for `profile`.
    pub fn new(profile: ServerProfile) -> Self {
        Self {
            profile,
            auth: Box::new(LocalAuthAndAccess),
            streams: Box::new(LocalStreamsTokens),
            e2ee_control: None,
        }
    }

    /// Creates a default local-only profile rooted at `api.lody.ai` with local capabilities.
    pub fn default_local() -> Self {
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: OFFICIAL_CLOUD_SERVER_ID.to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        Self::new(profile)
    }
}

impl LodyControlBackend for LocalAppServerControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self.auth.as_ref()
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self.streams.as_ref()
    }

    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        self.e2ee_control.as_deref()
    }
}

struct DisconnectedRepoTransport;

#[async_trait]
impl RepoTransport for DisconnectedRepoTransport {
    async fn send_request(&self, _env: &ClientEnvelope) -> Result<(), ClientError> {
        Err(ClientError::Rejected(
            "loro-repo engine transport is not connected".to_string(),
        ))
    }

    async fn send_keyring_secret(
        &self,
        _env: &KeyringSecretEnvelope,
        _secret: &[u8],
    ) -> Result<(), ClientError> {
        Err(ClientError::Rejected(
            "loro-repo engine transport is not connected".to_string(),
        ))
    }

    async fn recv(&self) -> Result<Option<ServerMessage>, ClientError> {
        Ok(None)
    }

    async fn close(&self) -> Result<(), ClientError> {
        Ok(())
    }
}

/// Real [`LodyClientPort`] wrapper combining [`LodyClientRuntime`] (`LoroE2eeRuntimeEngine` +
/// `LodyExternalDocBridge`) and [`TodayManager`] for `ClientCommand::Extended { namespace: "today", .. }`.
pub struct AssembledLodyClientPort {
    runtime: Arc<LodyClientRuntime>,
    today: Arc<TodayManager>,
}

impl AssembledLodyClientPort {
    /// Wraps `runtime` with a fresh [`TodayManager`] backed by `clock`.
    pub fn new(runtime: Arc<LodyClientRuntime>, clock: Arc<dyn ClockPort>) -> Self {
        Self {
            runtime,
            today: Arc::new(TodayManager::new(clock)),
        }
    }

    /// Accesses the underlying [`LodyClientRuntime`].
    pub fn client_runtime(&self) -> &Arc<LodyClientRuntime> {
        &self.runtime
    }

    /// Accesses the underlying [`TodayManager`].
    pub fn today_manager(&self) -> &Arc<TodayManager> {
        &self.today
    }
}

fn json_str_arg<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("payload.{key} must be a non-empty string"),
            )
        })
}

fn resolve_today_workspace_id(runtime: &LodyClientRuntime, payload: &Value) -> PortResult<String> {
    if let Some(ws) = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(ws.to_string());
    }
    runtime.active_workspace().map(|w| w.0).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "payload.workspaceId is required when no active workspace is selected",
        )
    })
}

async fn execute_today_command(
    runtime: &LodyClientRuntime,
    today: &TodayManager,
    action: &str,
    payload: Value,
) -> PortResult<ClientReply> {
    if !runtime.is_started() {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "lody client runtime is stopped; call start() first",
        ));
    }

    if action == "close_all" {
        today.close_all()?;
        return Ok(ClientReply::Accepted);
    }

    let workspace_id = resolve_today_workspace_id(runtime, &payload)?;
    let ws = WorkspaceId(workspace_id.clone());
    if matches!(
        runtime.e2ee_engine().workspace_security_mode(&ws),
        WorkspaceSecurityMode::Encrypted { .. }
    ) {
        drop(runtime.e2ee_engine().open_inbound_bytes(&ws, &[]).await?);
    }

    let user_id = json_str_arg(&payload, "userId")?;
    let data = match action {
        "list_dates" => serde_json::to_value(today.list_dates(&workspace_id, user_id)?),
        "open_page" => {
            let date = json_str_arg(&payload, "date")?;
            let cached = payload.get("cachedSnapshotBase64").and_then(Value::as_str);
            serde_json::to_value(today.open_page(&workspace_id, user_id, date, cached)?)
        }
        "close_page" => {
            let date = json_str_arg(&payload, "date")?;
            today.close_page(&workspace_id, user_id, date)?;
            Ok(json!({ "closed": true }))
        }
        "get_subtree" => {
            let date = json_str_arg(&payload, "date")?;
            let root_id = json_str_arg(&payload, "rootId")?;
            serde_json::to_value(today.get_subtree(&workspace_id, user_id, date, root_id)?)
        }
        "command" => {
            let date = json_str_arg(&payload, "date")?;
            let cmd_val = payload
                .get("command")
                .cloned()
                .unwrap_or_else(|| payload.clone());
            let cmd: TodayCommand = serde_json::from_value(cmd_val).map_err(|e| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("invalid TodayCommand: {e}"),
                )
            })?;
            serde_json::to_value(today.run_command(&workspace_id, user_id, date, cmd)?)
        }
        "extract" => {
            let date = json_str_arg(&payload, "date")?;
            let ids: Vec<String> = payload
                .get("ids")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let include_ancestors = payload
                .get("includeAncestors")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            serde_json::to_value(today.extract(
                &workspace_id,
                user_id,
                date,
                &ids,
                include_ancestors,
            )?)
        }
        "append_session" => {
            let date = json_str_arg(&payload, "date")?;
            let session_id = json_str_arg(&payload, "sessionId")?;
            let cached = payload.get("cachedSnapshotBase64").and_then(Value::as_str);
            serde_json::to_value(today.append_session(
                &workspace_id,
                user_id,
                date,
                session_id,
                cached,
            )?)
        }
        other => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("unsupported today action '{other}'"),
            ));
        }
    }
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

    Ok(ClientReply::Json {
        schema_version: 1,
        data,
    })
}

#[async_trait]
impl LodyClientPort for AssembledLodyClientPort {
    async fn start(&self, config: ClientStartConfig) -> PortResult<()> {
        self.runtime.start(config).await
    }

    async fn set_active(&self, workspace_id: Option<WorkspaceId>) -> PortResult<()> {
        self.runtime.set_active(workspace_id).await
    }

    async fn stop(&self) -> PortResult<()> {
        drop(self.today.close_all());
        self.runtime.stop().await
    }

    async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
        if let ClientCommand::Extended {
            ref namespace,
            ref action,
            ..
        } = command
            && namespace == "today"
        {
            let ClientCommand::Extended { payload, .. } = command else {
                return Err(PortError::new(PortErrorKind::Internal, "unreachable"));
            };
            return execute_today_command(&self.runtime, &self.today, action, payload).await;
        }
        self.runtime.execute(command).await
    }

    async fn subscribe_events(&self) -> PortResult<broadcast::Receiver<ClientEvent>> {
        self.runtime.subscribe_events().await
    }

    fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
        self.runtime.doc_bridge()
    }

    fn e2ee_engine(&self) -> Option<&dyn ClientE2eeEngine> {
        Some(self.runtime.e2ee_engine().as_ref())
    }
}

/// Configuration for assembling the full 4-layer `lody-app-server` runtime
/// (`LodyClientRuntime::with_e2ee_runtime` + `DaemonRuntime` + `T10` + `agentSubsystem`).
pub struct AppServerAssemblyConfig {
    pub data_dir: PathBuf,
    pub host_secret: String,
    pub startup_runner_token: Option<String>,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
    pub reverse_rpc_timeout: Duration,
    pub server_profile: Option<ServerProfile>,
    pub repo_client: Option<Arc<RepoClient>>,
    pub control_backend: Option<Arc<dyn LodyControlBackend>>,
    pub e2ee_store: Option<Arc<dyn E2eeStore>>,
    pub e2ee_blind_backend: Option<Arc<dyn E2eeBackend>>,
    pub e2ee_verifier: Option<Arc<dyn LedgerVerifier>>,
    pub initial_agent_subsystem_enabled: bool,
    pub daemon_config: DaemonSubsystemConfig,
}

impl AppServerAssemblyConfig {
    /// Creates an assembly config using `SqliteE2eeStore` in `data_dir` and local defaults.
    pub fn new(
        data_dir: PathBuf,
        host_secret: String,
        startup_runner_token: Option<String>,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        let daemon_config =
            DaemonSubsystemConfig::new(data_dir.clone(), Arc::clone(&clock), Arc::clone(&ids));
        Self {
            data_dir,
            host_secret,
            startup_runner_token,
            clock,
            ids,
            reverse_rpc_timeout: Duration::from_secs(10),
            server_profile: None,
            repo_client: None,
            control_backend: None,
            e2ee_store: None,
            e2ee_blind_backend: None,
            e2ee_verifier: None,
            initial_agent_subsystem_enabled: true,
            daemon_config,
        }
    }
}

/// Builds a [`LodyClientRuntime`] wired to [`LoroE2eeRuntimeEngine`] and [`RemoteDesktopHostBridge`].
///
/// Uses [`LodyClientRuntime::with_e2ee_runtime`] when no custom `blind_backend`/`verifier`
/// overrides are supplied, or configures [`LoroE2eeRuntimeEngine`] directly when overrides are present.
pub fn build_client_runtime_with_e2ee(
    repo_client: Arc<RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_store: Arc<dyn E2eeStore>,
    e2ee_blind_backend: Option<Arc<dyn E2eeBackend>>,
    e2ee_verifier: Option<Arc<dyn LedgerVerifier>>,
    clock: Arc<dyn ClockPort>,
) -> Arc<LodyClientRuntime> {
    if e2ee_blind_backend.is_none() && e2ee_verifier.is_none() {
        return Arc::new(LodyClientRuntime::with_e2ee_runtime(
            repo_client,
            control_backend,
            host_bridge,
            e2ee_store,
            clock,
        ));
    }

    let mut engine = LoroE2eeRuntimeEngine::new(
        Arc::clone(&repo_client),
        Arc::clone(&control_backend),
        Arc::clone(&host_bridge),
        e2ee_store,
        Arc::clone(&clock),
    );
    if let Some(blind) = e2ee_blind_backend {
        engine = engine.with_blind_backend(blind);
    }
    if let Some(verifier) = e2ee_verifier {
        engine = engine.with_verifier(verifier);
    }
    Arc::new(LodyClientRuntime::new(
        repo_client,
        control_backend,
        host_bridge,
        Arc::new(engine),
        clock,
    ))
}

/// Builds the full 4-layer [`AppServerState`] integrating:
/// - `LodyClientRuntime::with_e2ee_runtime(...)` (`LoroE2eeRuntimeEngine` + `TodayManager` +
///   `LodyExternalDocBridge` + reverse RPC `RemoteDesktopHostBridge`);
/// - `AgentSubsystemController` + `LocalDaemonSubsystemFactory` (`DaemonRuntime`, `T10`
///   `E2eeRemoteRpcGateway`, `sorbet/*` bridge, `DaemonStoreMirrorSink`);
/// - `DaemonAgentRunnerPort` enforcing `-32005 UNAVAILABLE` when `agentSubsystem` is disabled.
pub async fn build_assembled_server_state(
    config: AppServerAssemblyConfig,
) -> PortResult<Arc<AppServerState>> {
    std::fs::create_dir_all(&config.data_dir).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!(
                "failed to create data dir {}: {e}",
                config.data_dir.display()
            ),
            e,
        )
    })?;

    let tokens = Arc::new(TokenRegistry::new(
        config.host_secret,
        config.startup_runner_token,
    )?);
    let coordinator = Arc::new(DesktopHostCoordinator::new(config.reverse_rpc_timeout));
    let cas = Arc::new(CasStore::new(config.data_dir.join("cas"))?);
    let replays = Arc::new(ReplayRegistry::default());

    let host_bridge: Arc<dyn ClientHostBridge> =
        Arc::new(RemoteDesktopHostBridge::new(Arc::clone(&coordinator)));
    let repo_client = config.repo_client.unwrap_or_else(|| {
        RepoClient::new(
            Box::new(DisconnectedRepoTransport),
            ClientOptions::default(),
        )
    });
    let control_backend: Arc<dyn LodyControlBackend> =
        config
            .control_backend
            .unwrap_or_else(|| match config.server_profile {
                Some(profile) => Arc::new(LocalAppServerControlBackend::new(profile)),
                None => Arc::new(LocalAppServerControlBackend::default_local()),
            });
    let e2ee_store: Arc<dyn E2eeStore> = match config.e2ee_store {
        Some(store) => store,
        None => {
            let db_path = config.data_dir.join("e2ee.sqlite3");
            Arc::new(SqliteE2eeStore::open(&db_path).map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!(
                        "failed to open SqliteE2eeStore at {}: {e}",
                        db_path.display()
                    ),
                )
            })?)
        }
    };

    let client_runtime = build_client_runtime_with_e2ee(
        repo_client,
        control_backend,
        host_bridge,
        e2ee_store,
        config.e2ee_blind_backend,
        config.e2ee_verifier,
        Arc::clone(&config.clock),
    );
    let client_port: Arc<dyn LodyClientPort> = Arc::new(AssembledLodyClientPort::new(
        client_runtime,
        Arc::clone(&config.clock),
    ));
    let host_control = Arc::new(DefaultHostControlPort::new(
        config.data_dir.clone(),
        Arc::clone(&client_port),
    ));

    let daemon_factory: Arc<dyn DaemonSubsystemFactory> =
        Arc::new(LocalDaemonSubsystemFactory::new(config.daemon_config));
    let agent_subsystem = Arc::new(AgentSubsystemController::with_factory(daemon_factory));
    if config.initial_agent_subsystem_enabled {
        drop(
            agent_subsystem
                .enable(AgentSubsystemEnableParams::default(), 0)
                .await?,
        );
    }
    let agent_port: Arc<dyn AgentRunnerPort> = Arc::new(DaemonAgentRunnerPort::new(
        Arc::clone(&agent_subsystem),
        config.data_dir,
    ));

    let ports = Arc::new(AppServerPorts {
        client_port,
        host_control,
        agent_port,
        clock: config.clock,
        ids: config.ids,
    });

    Ok(Arc::new(AppServerState {
        server_name: "lody-app-server".to_string(),
        server_version: crate::APP_SERVER_VERSION.to_string(),
        tokens,
        coordinator,
        ports,
        agent_subsystem,
        cas,
        replays,
        outbound_config: OutboundQueueConfig::default(),
        cas_bypass_threshold_bytes: CAS_BYPASS_THRESHOLD_BYTES,
        shutdown: ShutdownCoordinator::default(),
    }))
}
