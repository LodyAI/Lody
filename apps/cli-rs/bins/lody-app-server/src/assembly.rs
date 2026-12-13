use crate::auth::{DesktopHostCoordinator, TokenRegistry};
use crate::cas::CasStore;
use crate::diagnostics::DiagnosticTracker;
use crate::ports::{
    AgentRunnerPort, AppServerPorts, DefaultHostControlPort, RemoteDesktopHostBridge,
    is_loopback_host,
};
use crate::queue::{OutboundQueueConfig, ReplayRegistry};
use crate::router::{AppServerState, ShutdownCoordinator};
use async_trait::async_trait;
use lody_agent::SorbetControlPort;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, RemoteE2eeRpcEnvelope, VerifiedPrincipal,
};
use lody_app_protocol::{
    CAS_BYPASS_THRESHOLD_BYTES, FileResolveLocalParams, FileResolveLocalResult, MachineRpcParams,
    MachineRpcResult, McpCallToolParams, McpCallToolResult, McpListToolsParams, McpListToolsResult,
    McpToolDescriptor, PreviewEndpointInfo, PreviewEndpointReportParams,
    PreviewEndpointReportResult, PreviewEndpointRevokeParams, PreviewEndpointRevokeResult,
    PreviewEndpointStatusParams, PreviewEndpointStatusResult, RunnerInvocationScope,
    SessionCallToolParams, SessionCallToolResult,
};
#[cfg(feature = "connected")]
use lody_client::BlindE2eeBackendFactory;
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
use lody_engine::LoroEngineHub;
use lody_env::HostEnv;
use lody_ports::{
    BackendPort, BackendProfile, ClockPort, ControlPlanePort, EntitlementPort, EntitlementStatus,
    IdGeneratorPort, MachineAccessCheck, MachineAccessDecision, MachineId, MachineIdentityPort,
    PortError, PortErrorKind, PortResult, PreviewCandidateRecord, SessionId, StorageLeaseMode,
    StreamsSyncToken, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use lody_runtime::{DaemonRuntime, E2eeWorkspaceTrustPort};
use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
use loro_e2ee::{E2eeBackend, E2eeStore, LedgerVerifier, SqliteE2eeStore};
#[cfg(test)]
use loro_repo_client::loro_repo_types::{ClientEnvelope, KeyringSecretEnvelope, ServerMessage};
#[cfg(test)]
use loro_repo_client::{ClientError, RepoTransport};
use loro_repo_client::{ClientOptions, RepoClient};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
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

struct EnabledDaemon {
    runtime: Option<Arc<DaemonRuntime>>,
    sorbet_mirror_active: bool,
    machine_id: Option<String>,
    mcp_dispatcher: Option<Arc<lody_entry::McpDispatcher>>,
}

enum SubsystemState {
    Disabled { closed: bool },
    Enabled(EnabledDaemon),
    Draining,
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
    pub host_env: Option<HostEnv>,
    pub has_isolated_backend_profile: bool,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
    pub storage_lease_mode: StorageLeaseMode,
    pub use_storage_lease: bool,
    pub in_memory_hub: Option<Arc<LoroEngineHub>>,
    pub sorbet_control: Option<Arc<dyn SorbetControlPort>>,
    pub e2ee_trust: Option<Arc<dyn E2eeWorkspaceTrustPort>>,
    pub e2ee_remote_control_enabled: bool,
    pub mirror_workspaces: Vec<WorkspaceId>,
    pub backend: Option<Arc<dyn BackendPort>>,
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
            host_env: None,
            has_isolated_backend_profile: false,
            clock,
            ids,
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            use_storage_lease: true,
            in_memory_hub: None,
            sorbet_control: None,
            e2ee_trust: None,
            e2ee_remote_control_enabled: true,
            mirror_workspaces: Vec::new(),
            backend: None,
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
        let mut cfg = lody_entry::DaemonHostConfig::new(
            self.config.data_dir.clone(),
            Arc::clone(&self.config.clock),
            Arc::clone(&self.config.ids),
        );
        cfg.host_env = self.config.host_env.clone();
        cfg.has_isolated_backend_profile = self.config.has_isolated_backend_profile;
        cfg.backend = self.config.backend.clone();
        cfg.storage_lease_mode = self.config.storage_lease_mode;
        cfg.use_storage_lease = self.config.use_storage_lease;
        cfg.default_cwd = Some(self.config.data_dir.clone());
        cfg.enable_mcp_stdio_mount = false;
        cfg.launch_mode = Some("electron".to_string());

        let host = lody_entry::open_standard_daemon_host!(
            config: cfg,
            in_memory_hub: self.config.in_memory_hub.clone(),
            sorbet_control: self.config.sorbet_control.clone(),
            e2ee_trust: self.config.e2ee_trust.clone(),
            e2ee_remote_control_enabled: self.config.e2ee_remote_control_enabled,
        )?;
        let (_machine_id, runtime, _service, _engine_hub) = host.into_parts();

        for ws in &self.config.mirror_workspaces {
            runtime.store_mirror_sink().register_workspace(ws.clone());
        }

        let sorbet_mirror_active = match runtime.start_sorbet_store_mirror().await {
            Ok(()) => true,
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => false,
            Err(err) => {
                runtime.shutdown().await;
                return Err(err);
            }
        };

        Ok((runtime, sorbet_mirror_active))
    }
}

/// Manages in-place enable/disable/status transitions of the `lody-daemon` subsystem
/// (`Run local agent` switch) without interrupting `UiClient` sync or browsing.
pub struct AgentSubsystemController {
    state: RwLock<SubsystemState>,
    factory: Option<Arc<dyn DaemonSubsystemFactory>>,
    transition_lock: AsyncMutex<()>,
    closed: AtomicBool,
    test_active_turns: AtomicU32,
}

impl AgentSubsystemController {
    /// Creates a stub controller for lightweight port-injected servers without a full `DaemonRuntime`.
    pub fn stub(initial_enabled: bool) -> Self {
        let initial_state = if initial_enabled {
            SubsystemState::Enabled(EnabledDaemon {
                runtime: None,
                sorbet_mirror_active: false,
                machine_id: None,
                mcp_dispatcher: None,
            })
        } else {
            SubsystemState::Disabled { closed: false }
        };
        Self {
            state: RwLock::new(initial_state),
            factory: None,
            transition_lock: AsyncMutex::new(()),
            closed: AtomicBool::new(false),
            test_active_turns: AtomicU32::new(0),
        }
    }

    /// Creates a controller backed by `factory` in disabled state until `enable` is invoked.
    pub fn with_factory(factory: Arc<dyn DaemonSubsystemFactory>) -> Self {
        Self {
            state: RwLock::new(SubsystemState::Disabled { closed: false }),
            factory: Some(factory),
            transition_lock: AsyncMutex::new(()),
            closed: AtomicBool::new(false),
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
        matches!(&*self.state.read(), SubsystemState::Enabled(_))
    }

    /// Returns the active [`DaemonRuntime`] if enabled and backed by a live daemon factory.
    pub fn active_runtime(&self) -> Option<Arc<DaemonRuntime>> {
        match &*self.state.read() {
            SubsystemState::Enabled(entry) => entry.runtime.as_ref().map(Arc::clone),
            SubsystemState::Disabled { .. } | SubsystemState::Draining => None,
        }
    }

    fn active_machine_id(&self) -> Option<String> {
        match &*self.state.read() {
            SubsystemState::Enabled(entry) => entry.machine_id.clone(),
            SubsystemState::Disabled { .. } | SubsystemState::Draining => None,
        }
    }

    fn active_mcp_dispatcher(&self) -> Option<(Arc<lody_entry::McpDispatcher>, String)> {
        match &*self.state.read() {
            SubsystemState::Enabled(entry) => entry.mcp_dispatcher.as_ref().map(|d| {
                (
                    Arc::clone(d),
                    entry
                        .machine_id
                        .clone()
                        .unwrap_or_else(|| "local".to_string()),
                )
            }),
            SubsystemState::Disabled { .. } | SubsystemState::Draining => None,
        }
    }

    fn is_closed_under_lock(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
            || matches!(
                &*self.state.read(),
                SubsystemState::Disabled { closed: true }
            )
    }

    /// Enables the local `lody-daemon` subsystem in-place (idempotent if already enabled).
    pub async fn enable(
        &self,
        _params: AgentSubsystemEnableParams,
        epoch: u64,
    ) -> PortResult<AgentSubsystemStatusResult> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is closed for server shutdown",
            ));
        }
        let _guard = self.transition_lock.lock().await;
        if self.is_closed_under_lock() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is closed for server shutdown",
            ));
        }
        if self.is_enabled() {
            let active_turns = self.active_agent_turns().await;
            return self.status_snapshot(epoch, active_turns);
        }

        let entry = match &self.factory {
            Some(factory) => {
                let (runtime, sorbet_mirror_active) = factory.start_daemon().await?;
                if self.is_closed_under_lock() {
                    runtime.shutdown().await;
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "agentSubsystem closed while starting daemon",
                    ));
                }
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
                let mcp_dispatcher = Some(Arc::new(lody_entry::McpDispatcher::new(
                    Arc::clone(&runtime) as Arc<dyn ApplicationService>,
                    crate::APP_SERVER_VERSION,
                )));
                EnabledDaemon {
                    runtime: Some(runtime),
                    sorbet_mirror_active,
                    machine_id,
                    mcp_dispatcher,
                }
            }
            None => EnabledDaemon {
                runtime: None,
                sorbet_mirror_active: false,
                machine_id: None,
                mcp_dispatcher: None,
            },
        };

        *self.state.write() = SubsystemState::Enabled(entry);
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
        self.disable_locked(false).await;
        let active_turns = self.active_agent_turns().await;
        self.status_snapshot(epoch, active_turns)
    }

    async fn disable_locked(&self, mark_closed: bool) {
        let previous = {
            let mut state_guard = self.state.write();
            match std::mem::replace(&mut *state_guard, SubsystemState::Draining) {
                SubsystemState::Enabled(entry) => Some(entry),
                SubsystemState::Disabled { .. } | SubsystemState::Draining => None,
            }
        };
        if let Some(entry) = previous
            && let Some(runtime) = entry.runtime
        {
            runtime.shutdown().await;
        }
        let closed_final = mark_closed || self.closed.load(Ordering::SeqCst);
        *self.state.write() = SubsystemState::Disabled {
            closed: closed_final,
        };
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

    /// Shuts down any active `DaemonRuntime` cleanly during server teardown and marks the
    /// subsystem terminally closed so queued `enable` calls cannot start a new daemon (`C-05`).
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let _guard = self.transition_lock.lock().await;
        self.disable_locked(true).await;
    }

    fn status_snapshot(
        &self,
        epoch: u64,
        active_agent_turns: u32,
    ) -> PortResult<AgentSubsystemStatusResult> {
        let guard = self.state.read();
        let (enabled, state, machine_id, sorbet_mirror_active, e2ee_gateway_active) = match &*guard
        {
            SubsystemState::Enabled(entry) => (
                true,
                "running".to_string(),
                entry.machine_id.clone(),
                entry.sorbet_mirror_active,
                entry.runtime.is_some(),
            ),
            SubsystemState::Draining => (false, "draining".to_string(), None, false, false),
            SubsystemState::Disabled { .. } => (false, "stopped".to_string(), None, false, false),
        };
        Ok(AgentSubsystemStatusResult {
            enabled,
            state,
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
    control_backend: Option<Arc<dyn LodyControlBackend>>,
    has_backend_profile: bool,
    preview_endpoints: Mutex<HashMap<(String, String), Vec<PreviewEndpointInfo>>>,
    next_endpoint_id: AtomicU64,
}

impl DaemonAgentRunnerPort {
    /// Creates a new [`DaemonAgentRunnerPort`] bound to `controller` and `workspace_root`.
    pub fn new(controller: Arc<AgentSubsystemController>, workspace_root: PathBuf) -> Self {
        Self {
            controller,
            workspace_root,
            control_backend: None,
            has_backend_profile: false,
            preview_endpoints: Mutex::new(HashMap::new()),
            next_endpoint_id: AtomicU64::new(1),
        }
    }

    pub(crate) fn with_control_backend(
        mut self,
        control_backend: Arc<dyn LodyControlBackend>,
        has_backend_profile: bool,
    ) -> Self {
        self.control_backend = Some(control_backend);
        self.has_backend_profile = has_backend_profile;
        self
    }

    async fn resolve_session_call_tool_account(
        &self,
        runtime: &DaemonRuntime,
    ) -> PortResult<UserId> {
        if let Some(control) = &self.control_backend
            && let Some(uid) = control.auth_and_access().current_user_id().await?
        {
            let trimmed = uid.0.trim();
            if !trimmed.is_empty() {
                return Ok(UserId(trimmed.to_string()));
            }
        }
        if self.has_backend_profile || runtime.is_connected_composition() {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "Session tool requires an authenticated account",
            ));
        }
        Ok(UserId("local-host".to_string()))
    }

    fn require_runtime(&self) -> PortResult<Arc<DaemonRuntime>> {
        self.controller.active_runtime().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; AgentRunner access unavailable",
            )
        })
    }

    fn require_mcp_dispatcher(&self) -> PortResult<(Arc<lody_entry::McpDispatcher>, String)> {
        self.controller.active_mcp_dispatcher().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "agentSubsystem is disabled; AgentRunner access unavailable",
            )
        })
    }

    fn agent_session_caller(
        &self,
        workspace_id: WorkspaceId,
        session_id: SessionId,
    ) -> VerifiedPrincipal {
        let machine_id = self
            .controller
            .active_machine_id()
            .filter(|m| !m.trim().is_empty())
            .unwrap_or_else(|| "local".to_string());
        VerifiedPrincipal::AgentSession {
            workspace_id,
            session_id,
            machine_id: MachineId(machine_id),
            account_id: None,
        }
    }
}

#[async_trait]
impl AgentRunnerPort for DaemonAgentRunnerPort {
    async fn machine_rpc(
        &self,
        params: MachineRpcParams,
        scope: Option<&RunnerInvocationScope>,
    ) -> PortResult<MachineRpcResult> {
        let runtime = self.require_runtime()?;
        let scope = scope.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner machine/rpc requires a bound invocation_token scope",
            )
        })?;
        if params.workspace_id.as_deref() != Some(scope.workspace_id.as_str())
            || params.session_id.as_deref() != Some(scope.session_id.as_str())
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner machine/rpc scope mismatch",
            ));
        }

        let ws_id = WorkspaceId(scope.workspace_id.clone());
        let session_id = SessionId(scope.session_id.clone());
        let machine_id = match self.controller.active_machine_id() {
            Some(mid) if !mid.trim().is_empty() => mid,
            _ => {
                let probe_caller = VerifiedPrincipal::AgentSession {
                    workspace_id: ws_id.clone(),
                    session_id: session_id.clone(),
                    machine_id: MachineId("local".to_string()),
                    account_id: None,
                };
                match runtime
                    .query_async(&probe_caller, AppQuery::DaemonStatus)
                    .await?
                {
                    AppResponse::DaemonStatus(v) => v.machine_id.0,
                    _ => {
                        return Err(PortError::new(
                            PortErrorKind::Internal,
                            "unexpected response to DaemonStatus query",
                        ));
                    }
                }
            }
        };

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

        let account_id = self.resolve_session_call_tool_account(&runtime).await?;
        let caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws_id.clone(),
            session_id: session_id.clone(),
            machine_id: MachineId(machine_id.clone()),
            account_id: Some(account_id),
        };

        let data = lody_entry::dispatch_machine_rpc_value(
            runtime as Arc<dyn ApplicationService>,
            &machine_id,
            caller,
            ws_id,
            &params.method,
            Some(session_id.0.as_str()),
            &params.params,
        )
        .await?;

        Ok(MachineRpcResult { ok: true, data })
    }

    async fn mcp_list_tools(&self, _params: McpListToolsParams) -> PortResult<McpListToolsResult> {
        let (dispatcher, machine_id) = self.require_mcp_dispatcher()?;
        let ctx = lody_entry::McpRequestContext {
            session_id: SessionId("mcp-list".to_string()),
            workspace_id: WorkspaceId("local".to_string()),
            machine_id,
            workdir: self.workspace_root.to_string_lossy().into_owned(),
        };
        let resp = dispatcher
            .dispatch_jsonrpc(
                &ctx,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/list",
                    "params": {},
                }),
            )
            .await
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "empty tools/list reply"))?;
        let tools_arr = resp
            .get("result")
            .and_then(|r| r.get("tools"))
            .and_then(Value::as_array)
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Internal, "invalid tools/list reply payload")
            })?;
        let tools = tools_arr
            .iter()
            .filter_map(|item| {
                let name = item.get("name").and_then(Value::as_str)?.to_string();
                let description = item
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let input_schema = item
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                Some(McpToolDescriptor {
                    name,
                    description,
                    input_schema,
                })
            })
            .collect();
        Ok(McpListToolsResult { tools })
    }

    async fn mcp_call_tool(&self, params: McpCallToolParams) -> PortResult<McpCallToolResult> {
        let (dispatcher, machine_id) = self.require_mcp_dispatcher()?;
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
        let ctx = lody_entry::McpRequestContext {
            session_id,
            workspace_id: ws_id,
            machine_id,
            workdir: self.workspace_root.to_string_lossy().into_owned(),
        };
        let resp = dispatcher
            .dispatch_jsonrpc(
                &ctx,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": params.tool_name,
                        "arguments": params.arguments,
                    },
                }),
            )
            .await
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "empty tools/call reply"))?;

        if let Some(err_val) = resp.get("error") {
            return Ok(McpCallToolResult {
                is_error: true,
                content: err_val.clone(),
            });
        }
        let result = resp.get("result").cloned().unwrap_or(Value::Null);
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let content = result.get("content").cloned().unwrap_or(result);
        Ok(McpCallToolResult { is_error, content })
    }

    async fn session_call_tool(
        &self,
        params: SessionCallToolParams,
        scope: Option<&RunnerInvocationScope>,
    ) -> PortResult<SessionCallToolResult> {
        let runtime = self.require_runtime()?;
        let (dispatcher, _) = self.require_mcp_dispatcher()?;
        let scope = scope.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner session/call-tool requires a bound invocation_token scope",
            )
        })?;
        if params.workspace_id != scope.workspace_id || params.session_id != scope.session_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner session/call-tool scope mismatch",
            ));
        }
        if let Some(req_tid) = params.turn_id.as_deref() {
            if req_tid.trim().is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "AgentRunner turnId must not be empty",
                ));
            }
            if let Some(bound_tid) = &scope.turn_id
                && req_tid != bound_tid
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AgentRunner invocation_token turn mismatch",
                ));
            }
        }
        let ws_id = WorkspaceId(scope.workspace_id.clone());
        let session_id = SessionId(scope.session_id.clone());
        let machine_id = match self.controller.active_machine_id() {
            Some(mid) if !mid.trim().is_empty() => mid,
            _ => {
                let probe_caller = VerifiedPrincipal::AgentSession {
                    workspace_id: ws_id.clone(),
                    session_id: session_id.clone(),
                    machine_id: MachineId("local".to_string()),
                    account_id: None,
                };
                match runtime
                    .query_async(&probe_caller, AppQuery::DaemonStatus)
                    .await?
                {
                    AppResponse::DaemonStatus(v) => v.machine_id.0,
                    _ => {
                        return Err(PortError::new(
                            PortErrorKind::Internal,
                            "unexpected response to DaemonStatus query",
                        ));
                    }
                }
            }
        };
        let account_id = self.resolve_session_call_tool_account(&runtime).await?;
        let caller = VerifiedPrincipal::AgentSession {
            workspace_id: ws_id.clone(),
            session_id: session_id.clone(),
            machine_id: MachineId(machine_id.clone()),
            account_id: Some(account_id),
        };
        let effective_turn_id = params.turn_id.as_deref().or(scope.turn_id.as_deref());
        let normalized_args = if params.arguments.is_null() {
            json!({})
        } else {
            params.arguments
        };
        let out = lody_entry::execute_session_call_tool(lody_entry::SessionCallToolRequest {
            service: runtime as Arc<dyn ApplicationService>,
            dispatcher: &dispatcher,
            caller: &caller,
            expected_machine_id: &machine_id,
            workspace_id: ws_id,
            session_id,
            expected_turn_id: effective_turn_id,
            tool_name: &params.tool_name,
            arguments: &normalized_args,
        })
        .await?;
        Ok(SessionCallToolResult {
            ok: !out.is_error,
            output: out.into_machine_rpc_result(),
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
        let caller = self.agent_session_caller(
            WorkspaceId(params.workspace_id.clone()),
            SessionId(params.session_id.clone()),
        );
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

struct AppServerControlBackendPortAdapter {
    control: Arc<dyn LodyControlBackend>,
    port_profile: BackendProfile,
}

impl AppServerControlBackendPortAdapter {
    fn new(control: Arc<dyn LodyControlBackend>) -> Self {
        let port_profile = control.profile().to_port_backend_profile();
        Self {
            control,
            port_profile,
        }
    }

    fn run_sync<F, T>(fut: F) -> PortResult<T>
    where
        F: std::future::Future<Output = PortResult<T>> + Send,
        T: Send,
    {
        match tokio::runtime::Handle::try_current() {
            Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                tokio::task::block_in_place(|| handle.block_on(fut))
            }
            Ok(_) | Err(_) => std::thread::scope(|scope| {
                scope
                    .spawn(|| {
                        let rt = tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build()
                            .map_err(|e| {
                                PortError::new(
                                    PortErrorKind::Internal,
                                    format!("app-server backend adapter runtime init failed: {e}"),
                                )
                            })?;
                        rt.block_on(fut)
                    })
                    .join()
                    .map_err(|_| {
                        PortError::new(
                            PortErrorKind::Internal,
                            "app-server backend adapter thread panicked",
                        )
                    })?
            }),
        }
    }
}

impl ControlPlanePort for AppServerControlBackendPortAdapter {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Self::run_sync(self.control.auth_and_access().verify_machine_access(check))
    }

    fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()> {
        Self::run_sync(
            self.control
                .auth_and_access()
                .register_machine(workspace_id, machine_id),
        )
    }

    fn mint_streams_sync_token(&self, workspace_id: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Self::run_sync(
            self.control
                .streams_tokens()
                .mint_streams_sync_token(workspace_id),
        )
    }

    fn verify_session_history_read(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        _session_id: &SessionId,
        request_token: &str,
    ) -> PortResult<bool> {
        if request_token.trim().is_empty() {
            return Ok(false);
        }
        let requester = Self::run_sync(self.control.auth_and_access().current_user_id())?;
        let Some(requester_user_id) = requester else {
            return Ok(false);
        };
        let decision = self.verify_machine_access(&MachineAccessCheck {
            workspace_id: workspace_id.clone(),
            requester_user_id,
            machine_id: Some(machine_id.clone()),
            local_project_id: None,
        })?;
        Ok(matches!(decision, MachineAccessDecision::Allowed))
    }

    fn has_authenticated_session(&self) -> Option<bool> {
        match Self::run_sync(self.control.auth_and_access().current_user_id()) {
            Ok(Some(uid)) => Some(!uid.0.trim().is_empty()),
            Ok(None) | Err(_) => Some(false),
        }
    }

    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Self::run_sync(self.control.auth_and_access().current_user_id())
    }
}

impl EntitlementPort for AppServerControlBackendPortAdapter {
    fn workspace_entitlement(&self, workspace_id: &WorkspaceId) -> PortResult<EntitlementStatus> {
        let Some(entitlement) = self.control.entitlement() else {
            return Err(PortError::capability_unavailable("billing"));
        };
        Self::run_sync(entitlement.workspace_entitlement(workspace_id))
    }
}

impl BackendPort for AppServerControlBackendPortAdapter {
    fn profile(&self) -> &BackendProfile {
        &self.port_profile
    }

    fn control_plane(&self) -> &dyn ControlPlanePort {
        self
    }

    fn entitlement(&self) -> Option<&dyn EntitlementPort> {
        self.control
            .entitlement()
            .map(|_| self as &dyn EntitlementPort)
    }
}

#[cfg(test)]
struct DisconnectedRepoTransport;

#[cfg(test)]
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

/// Constructs a disconnected in-memory [`RepoClient`] strictly for `#[cfg(test)]` suites.
#[cfg(test)]
pub fn disconnected_repo_client_for_tests() -> Arc<RepoClient> {
    RepoClient::new(
        Box::new(DisconnectedRepoTransport),
        ClientOptions::default(),
    )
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
    pub bearer_token: Option<String>,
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
            bearer_token: None,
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

#[cfg(feature = "connected")]
struct RuntimeDeviceCredentialResolver {
    engine: std::sync::Weak<LoroE2eeRuntimeEngine>,
}

#[cfg(feature = "connected")]
#[async_trait]
impl lody_backend::DeviceCredentialResolver for RuntimeDeviceCredentialResolver {
    async fn resolve_device_credential(
        &self,
        workspace_id: &str,
        genesis_hash: Option<&str>,
    ) -> Result<lody_backend::SecretString, loro_e2ee::BackendError> {
        let Some(engine) = self.engine.upgrade() else {
            return Err(loro_e2ee::BackendError::Unauthorized(
                "e2ee runtime engine is dropped".to_string(),
            ));
        };
        let ws = WorkspaceId(workspace_id.to_string());
        match engine
            .resolve_active_device_credential_hex(&ws, genesis_hash)
            .await
        {
            Ok(hex_cred) => Ok(lody_backend::SecretString::new(hex_cred.as_str())),
            Err(err) => match err.kind {
                PortErrorKind::NotFound | PortErrorKind::Unavailable => {
                    Err(loro_e2ee::BackendError::NotFound)
                }
                PortErrorKind::Unauthorized | PortErrorKind::Forbidden => {
                    Err(loro_e2ee::BackendError::Unauthorized(err.message))
                }
                PortErrorKind::InvalidInput => Err(loro_e2ee::BackendError::Protocol(err.message)),
                _ => Err(loro_e2ee::BackendError::Protocol(err.message)),
            },
        }
    }
}

#[cfg(feature = "connected")]
struct ConnectedClientRuntimeConfig {
    repo_client: Arc<RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_store: Arc<dyn E2eeStore>,
    e2ee_verifier: Option<Arc<dyn LedgerVerifier>>,
    profile: ServerProfile,
    bearer_token: Option<String>,
    clock: Arc<dyn ClockPort>,
}

#[cfg(feature = "connected")]
fn build_connected_client_runtime_with_engine(
    cfg: ConnectedClientRuntimeConfig,
) -> (Arc<LodyClientRuntime>, Arc<LoroE2eeRuntimeEngine>) {
    let ConnectedClientRuntimeConfig {
        repo_client,
        control_backend,
        host_bridge,
        e2ee_store,
        e2ee_verifier,
        profile,
        bearer_token,
        clock,
    } = cfg;
    let engine: Arc<LoroE2eeRuntimeEngine> = Arc::new_cyclic(|weak_engine| {
        let resolver: Arc<dyn lody_backend::DeviceCredentialResolver> =
            Arc::new(RuntimeDeviceCredentialResolver {
                engine: std::sync::Weak::clone(weak_engine),
            });
        let factory_profile = profile;
        let factory_bearer = bearer_token;
        let factory_clock = Arc::clone(&clock);
        let factory: BlindE2eeBackendFactory = Arc::new(move |ws_id: &WorkspaceId| {
            match lody_backend::ConvexE2eeBackend::from_profile_with_resolver(
                factory_profile.clone(),
                ws_id.0.clone(),
                factory_bearer.clone(),
                Arc::clone(&resolver),
                Arc::clone(&factory_clock),
            ) {
                Ok(backend) => Some(Arc::new(backend) as Arc<dyn E2eeBackend>),
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %ws_id.0,
                        error = %err,
                        "failed to construct ConvexE2eeBackend for workspace"
                    );
                    None
                }
            }
        });
        let mut engine = LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_client),
            Arc::clone(&control_backend),
            Arc::clone(&host_bridge),
            Arc::clone(&e2ee_store),
            Arc::clone(&clock),
        )
        .with_blind_backend_factory(factory);
        if let Some(ref verifier) = e2ee_verifier {
            engine = engine.with_verifier(Arc::clone(verifier));
        }
        engine
    });
    let engine_dyn: Arc<dyn ClientE2eeEngine> = Arc::clone(&engine) as Arc<dyn ClientE2eeEngine>;
    let runtime = Arc::new(LodyClientRuntime::new(
        repo_client,
        control_backend,
        host_bridge,
        engine_dyn,
        clock,
    ));
    (runtime, engine)
}

#[cfg(feature = "connected")]
fn build_connected_client_runtime(cfg: ConnectedClientRuntimeConfig) -> Arc<LodyClientRuntime> {
    build_connected_client_runtime_with_engine(cfg).0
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

    let mut daemon_config = config.daemon_config;
    let host_bridge: Arc<dyn ClientHostBridge> =
        Arc::new(RemoteDesktopHostBridge::new(Arc::clone(&coordinator)));
    let repo_client = match config.repo_client {
        Some(client) => client,
        None => {
            let engine_hub = match &daemon_config.in_memory_hub {
                Some(hub) => Arc::clone(hub),
                None => {
                    let ctx =
                        lody_entry::prepare_daemon_host_context(lody_entry::DaemonHostConfig {
                            effective_data_dir: config.data_dir.clone(),
                            host_env: daemon_config.host_env.clone(),
                            has_isolated_backend_profile: daemon_config
                                .has_isolated_backend_profile,
                            backend: None,
                            storage_lease_mode: daemon_config.storage_lease_mode,
                            use_storage_lease: false,
                            clock: Arc::clone(&config.clock),
                            ids: Arc::clone(&config.ids),
                            default_cwd: Some(config.data_dir.clone()),
                            enable_mcp_stdio_mount: false,
                            launch_mode: Some("electron".to_string()),
                        })?;
                    let identity_store = LocalMachineIdentityStore::new(MachineIdentityConfig {
                        data_dir: config.data_dir.clone(),
                        is_default_data_dir: ctx.is_default_data_dir,
                        namespace: ctx.host_env.platform.namespace().to_string(),
                        user_identity: ctx.host_env.user_identity.clone(),
                        state_anchor_dir: ctx.host_env.state_anchor_dir.clone(),
                        platform: HostEnv::os_platform_tag(),
                    })
                    .with_clock(Arc::clone(&config.clock));
                    let machine_id = identity_store.get_or_create_machine_id()?;
                    let hub = LoroEngineHub::open_dir(&config.data_dir, machine_id)?;
                    daemon_config.in_memory_hub = Some(Arc::clone(&hub));
                    hub
                }
            };
            engine_hub
                .engine()
                .connect_in_process(ClientOptions::default())
        }
    };
    let saved_profile = if config.server_profile.is_none() {
        lody_core::profile::load_server_profile(&config.data_dir)
            .ok()
            .flatten()
    } else {
        None
    };
    let resolved_profile = config.server_profile.clone().or(saved_profile);
    let has_backend_profile = config.control_backend.is_some() || resolved_profile.is_some();
    if let Some(ref profile) = resolved_profile {
        daemon_config.has_isolated_backend_profile = !profile.server_id.is_official_cloud();
    }
    #[cfg(feature = "connected")]
    let resolved_bearer_token = config.bearer_token.clone().or_else(|| {
        resolved_profile
            .as_ref()
            .and_then(|profile| lody_backend::load_server_bearer_token(&config.data_dir, profile))
    });
    let control_backend: Arc<dyn LodyControlBackend> = match config.control_backend {
        Some(backend) => backend,
        None => match resolved_profile.clone() {
            Some(profile) => {
                #[cfg(feature = "connected")]
                {
                    Arc::new(lody_backend::ConvexControlBackend::from_profile(
                        profile,
                        resolved_bearer_token.clone(),
                        Arc::clone(&config.clock),
                    )?)
                }
                #[cfg(not(feature = "connected"))]
                {
                    Arc::new(LocalAppServerControlBackend::new(profile))
                }
            }
            None => Arc::new(LocalAppServerControlBackend::default_local()),
        },
    };
    #[cfg(feature = "connected")]
    let connected_e2ee_profile: Option<ServerProfile> = if config.e2ee_blind_backend.is_none() {
        resolved_profile
            .as_ref()
            .filter(|profile| profile.supports(lody_ports::PlatformCapability::CloudSync))
            .cloned()
    } else {
        None
    };
    if daemon_config.backend.is_none() && has_backend_profile {
        daemon_config.backend = Some(Arc::new(AppServerControlBackendPortAdapter::new(
            Arc::clone(&control_backend),
        )));
    }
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

    #[cfg(feature = "connected")]
    let client_runtime = if let Some(cloud_profile) = connected_e2ee_profile {
        build_connected_client_runtime(ConnectedClientRuntimeConfig {
            repo_client,
            control_backend: Arc::clone(&control_backend),
            host_bridge,
            e2ee_store,
            e2ee_verifier: config.e2ee_verifier,
            profile: cloud_profile,
            bearer_token: resolved_bearer_token,
            clock: Arc::clone(&config.clock),
        })
    } else {
        build_client_runtime_with_e2ee(
            repo_client,
            Arc::clone(&control_backend),
            host_bridge,
            e2ee_store,
            config.e2ee_blind_backend,
            config.e2ee_verifier,
            Arc::clone(&config.clock),
        )
    };
    #[cfg(not(feature = "connected"))]
    let client_runtime = build_client_runtime_with_e2ee(
        repo_client,
        Arc::clone(&control_backend),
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
        Arc::new(LocalDaemonSubsystemFactory::new(daemon_config));
    let agent_subsystem = Arc::new(AgentSubsystemController::with_factory(daemon_factory));
    if config.initial_agent_subsystem_enabled {
        drop(
            agent_subsystem
                .enable(AgentSubsystemEnableParams::default(), 0)
                .await?,
        );
    }
    let agent_port: Arc<dyn AgentRunnerPort> = Arc::new(
        DaemonAgentRunnerPort::new(Arc::clone(&agent_subsystem), config.data_dir.clone())
            .with_control_backend(control_backend, has_backend_profile),
    );

    let started_at_ms = config.clock.now_epoch_ms().as_i64();
    let diagnostics = Arc::new(DiagnosticTracker::new(started_at_ms));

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
        data_dir: config.data_dir,
        tokens,
        coordinator,
        ports,
        agent_subsystem,
        cas,
        replays,
        diagnostics,
        outbound_config: OutboundQueueConfig::default(),
        cas_bypass_threshold_bytes: CAS_BYPASS_THRESHOLD_BYTES,
        shutdown: ShutdownCoordinator::default(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{SequentialIdGenerator, VirtualClock};
    use std::sync::atomic::AtomicUsize;

    struct BarrierDaemonFactory {
        data_dir: PathBuf,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
        start_calls: AtomicUsize,
        entered_tx: tokio::sync::watch::Sender<bool>,
        release_rx: tokio::sync::watch::Receiver<bool>,
    }

    #[async_trait]
    impl DaemonSubsystemFactory for BarrierDaemonFactory {
        async fn start_daemon(&self) -> PortResult<(Arc<DaemonRuntime>, bool)> {
            self.start_calls.fetch_add(1, Ordering::SeqCst);
            self.entered_tx.send_replace(true);
            let mut rx = self.release_rx.clone();
            rx.wait_for(|released| *released)
                .await
                .expect("release channel open");
            let cfg = DaemonSubsystemConfig::new(
                self.data_dir.clone(),
                Arc::clone(&self.clock),
                Arc::clone(&self.ids),
            );
            LocalDaemonSubsystemFactory::new(cfg).start_daemon().await
        }
    }

    #[tokio::test]
    async fn c05_closed_subsystem_rejects_queued_and_inflight_enable_without_leaking_daemon() {
        let dir = tempfile::tempdir().expect("tempdir");
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
        let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
        let (release_tx, release_rx) = tokio::sync::watch::channel(false);
        let factory = Arc::new(BarrierDaemonFactory {
            data_dir: dir.path().to_path_buf(),
            clock,
            ids,
            start_calls: AtomicUsize::new(0),
            entered_tx,
            release_rx,
        });
        let controller = Arc::new(AgentSubsystemController::with_factory(
            Arc::clone(&factory) as Arc<dyn DaemonSubsystemFactory>
        ));

        // 1. In-flight enable interrupted by shutdown() shuts down any started runtime and never publishes Enabled.
        let c_enable = Arc::clone(&controller);
        let enable_task = tokio::spawn(async move {
            c_enable
                .enable(AgentSubsystemEnableParams::default(), 1)
                .await
        });
        entered_rx
            .wait_for(|entered| *entered)
            .await
            .expect("entered start_daemon");

        let c_shut = Arc::clone(&controller);
        let shut_task = tokio::spawn(async move {
            c_shut.shutdown().await;
        });
        tokio::task::yield_now().await;

        // Release start_daemon so in-flight enable completes its factory call after shutdown flagged closed.
        release_tx.send_replace(true);
        let enable_res = enable_task.await.expect("enable join");
        assert_eq!(
            enable_res
                .expect_err("enable during shutdown must fail")
                .kind,
            PortErrorKind::Unavailable
        );
        shut_task.await.expect("shutdown join");
        assert!(controller.active_runtime().is_none());
        assert_eq!(factory.start_calls.load(Ordering::SeqCst), 1);

        // 2. Subsequent enable after shutdown fails fast without invoking start_daemon again.
        let post_shut = controller
            .enable(AgentSubsystemEnableParams::default(), 2)
            .await
            .expect_err("post-shutdown enable must reject");
        assert_eq!(post_shut.kind, PortErrorKind::Unavailable);
        assert_eq!(factory.start_calls.load(Ordering::SeqCst), 1);
        assert!(controller.active_runtime().is_none());
    }

    #[cfg(feature = "connected")]
    #[tokio::test]
    async fn connected_assembly_wires_convex_e2ee_backend_factory_for_cloud_profile() {
        use lody_core::{
            BackendCapabilities, BackendNetworkPolicy, ServerId, WellKnownDiscoveryDoc,
        };
        use lody_ports::CapabilitySet;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = format!("http://{addr}");

        let server_task = tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                drop(stream.read(&mut buf).await);
                let body = r#"{"status":"success","value":[]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                drop(stream.write_all(resp.as_bytes()).await);
            }
        });

        let dir = tempfile::tempdir().expect("tempdir");
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids = Arc::new(SequentialIdGenerator::new(1));
        let profile = ServerProfile {
            server_id: ServerId("test-connected-e2ee".to_string()),
            server_origin: origin.clone(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "test-connected-e2ee".to_string(),
                control_api_url: origin.clone(),
                auth_issuer_url: origin,
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                    rpc_secret_v2: false,
                },
            },
            network: BackendNetworkPolicy::default(),
        };

        let mut cfg = AppServerAssemblyConfig::new(
            dir.path().to_path_buf(),
            "host-connected-test".to_string(),
            None,
            clock,
            ids,
        );
        let start_profile = profile.clone();
        cfg.server_profile = Some(profile);
        cfg.bearer_token = Some("bearer-connected-1".to_string());
        cfg.initial_agent_subsystem_enabled = false;
        cfg.daemon_config.use_storage_lease = false;

        let state = build_assembled_server_state(cfg)
            .await
            .expect("build connected assembled server state");
        state
            .ports
            .client_port
            .start(ClientStartConfig {
                server_profile: start_profile,
                base_data_dir: dir.path().to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start connected client runtime");
        let reply = state
            .ports
            .client_port
            .execute(ClientCommand::E2ee {
                action: "pair_list_pending".to_string(),
                workspace_id: WorkspaceId("ws-connected-1".to_string()),
                payload: json!({}),
            })
            .await
            .expect("connected pair_list_pending should reach loopback Convex server instead of Unsupported");
        match reply {
            ClientReply::Json { data, .. } => {
                assert_eq!(data["pending"], json!([]));
            }
            ClientReply::Accepted => panic!("expected json reply"),
        }

        server_task.abort();
    }

    #[cfg(feature = "connected")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_runtime_derives_per_workspace_credentials_syncs_envelopes_and_approves_two_workspaces()
     {
        use lody_client::KekCustodyPort;
        use lody_core::{
            BackendCapabilities, BackendNetworkPolicy, ServerId, WellKnownDiscoveryDoc,
        };
        use lody_ports::CapabilitySet;
        use loro_e2ee::loro_e2ee_core::ProtocolProfile;
        use loro_e2ee::loro_e2ee_core::protocol::epoch::envelope::envelope_routing;
        use loro_e2ee::loro_e2ee_core::protocol::ledger::{
            decode_device_evidence_key_bundle, hash_record_bytes,
        };
        use loro_e2ee::loro_e2ee_core::protocol::pairing::decode_pairing_request;
        use loro_e2ee::{
            AccountPairingInvitationDto, AccountPairingPublishRequest, AccountPairingSubmitRequest,
            BackendError, DirectKeyringSync, E2eeBackend, E2eeRuntime, E2eeRuntimeConfig,
            MemE2eeStore, MemKekCustody, MockE2eeClock, RotationKind, SimControlCloud,
        };
        use sha2::{Digest, Sha256};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        struct TestKekPort {
            blobs: Mutex<HashMap<(String, String), Vec<u8>>>,
        }

        #[async_trait]
        impl KekCustodyPort for TestKekPort {
            async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
                Ok(self
                    .blobs
                    .lock()
                    .get(&(namespace.to_string(), key_id.to_string()))
                    .cloned())
            }

            async fn store_kek(
                &self,
                namespace: &str,
                key_id: &str,
                wrapped_kek: &[u8],
            ) -> PortResult<()> {
                self.blobs.lock().insert(
                    (namespace.to_string(), key_id.to_string()),
                    wrapped_kek.to_vec(),
                );
                Ok(())
            }

            async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
                self.blobs
                    .lock()
                    .remove(&(namespace.to_string(), key_id.to_string()));
                Ok(())
            }
        }

        struct TestHostBridge {
            token: String,
            kek: TestKekPort,
        }

        #[async_trait]
        impl ClientHostBridge for TestHostBridge {
            async fn current_auth_token(
                &self,
                _server_id: &ServerId,
            ) -> PortResult<Option<String>> {
                Ok(Some(self.token.clone()))
            }

            fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
                Some(&self.kek)
            }
        }

        #[derive(Default)]
        struct LoopbackHub {
            groups: HashMap<String, [u8; 32]>,
            cred_hashes: HashMap<[u8; 32], String>,
            device_ids: HashMap<[u8; 32], [u8; 32]>,
            fetched_creds: Vec<(String, String)>,
            published_creds: Vec<(String, String)>,
        }

        async fn read_http_json(stream: &mut tokio::net::TcpStream) -> Option<Value> {
            let mut raw = Vec::new();
            let mut tmp = [0u8; 2048];
            let header_end = loop {
                let n = stream.read(&mut tmp).await.ok()?;
                if n == 0 {
                    return None;
                }
                raw.extend_from_slice(&tmp[..n]);
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let header_text = std::str::from_utf8(&raw[..header_end]).ok()?;
            let content_len = header_text
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            while raw.len() < header_end + content_len {
                let n = stream.read(&mut tmp).await.ok()?;
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&tmp[..n]);
            }
            serde_json::from_slice(&raw[header_end..header_end + content_len]).ok()
        }

        let dir = tempfile::tempdir().expect("tempdir");
        let cloud_sim = Arc::new(SimControlCloud::default());
        let e2ee_clock = Arc::new(MockE2eeClock::new(1_760_000_000_000));
        let user_id = [0x11u8; 32];
        let member_id = [0x22u8; 16];

        let mut peer_groups = Vec::new();
        for ws in ["ws-alpha", "ws-beta"] {
            let mut cfg = E2eeRuntimeConfig::new(
                "test-connected-multi",
                ws,
                Arc::clone(&cloud_sim) as Arc<dyn E2eeBackend>,
                Arc::new(MemE2eeStore::new()),
                Arc::new(MemKekCustody::new(format!("kek-{ws}"))),
                Arc::new(DirectKeyringSync::new()),
            );
            cfg.clock = Arc::clone(&e2ee_clock) as Arc<dyn loro_e2ee::E2eeClock>;
            let rt = E2eeRuntime::new(cfg);
            let gid = rt
                .create_group(user_id, member_id)
                .await
                .expect("create peer group");
            peer_groups.push((ws.to_string(), rt, gid));
        }

        let hub_state = Arc::new(AsyncMutex::new(LoopbackHub {
            groups: peer_groups
                .iter()
                .map(|(ws, _, gid)| (ws.clone(), *gid))
                .collect(),
            ..LoopbackHub::default()
        }));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let origin = format!("http://{addr}");

        let srv_cloud = Arc::clone(&cloud_sim);
        let srv_state = Arc::clone(&hub_state);
        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let srv_cloud = Arc::clone(&srv_cloud);
                let srv_state = Arc::clone(&srv_state);
                tokio::spawn(async move {
                    let Some(body) = read_http_json(&mut stream).await else {
                        return;
                    };
                    let path = body.get("path").and_then(Value::as_str).unwrap_or("");
                    let args = body.get("args").cloned().unwrap_or(Value::Null);

                    let reply_val: Value = match path {
                        "e2eeAccountPairing:submit" => {
                            let req: AccountPairingSubmitRequest =
                                serde_json::from_value(args).expect("submit req");
                            let raw_req = loro_e2ee::from_hex(&req.request_hex).expect("req hex");
                            let decoded =
                                decode_pairing_request(&raw_req).expect("decode pairing req");
                            {
                                let mut g = srv_state.lock().await;
                                for row in &decoded.rows {
                                    let kb =
                                        decode_device_evidence_key_bundle(&row.possession_evidence)
                                            .expect("decode possession evidence key bundle");
                                    let dev_id = kb.device_id(&ProtocolProfile::LODY_V1);
                                    g.device_ids.insert(row.genesis, dev_id);
                                    g.cred_hashes.insert(
                                        row.genesis,
                                        loro_e2ee::to_lower_hex(&row.credential_hash),
                                    );
                                }
                            }
                            let res = srv_cloud.pairing_submit(req).await.expect("submit");
                            serde_json::to_value(res).expect("submit json")
                        }
                        "e2eeAccountPairing:claim" => {
                            let lookup_id =
                                args.get("lookupId").and_then(Value::as_str).unwrap_or("");
                            let res = srv_cloud.pairing_claim(lookup_id).await.expect("claim");
                            serde_json::to_value(res).expect("claim json")
                        }
                        "e2eeWorkspaces:history" => {
                            let ws_id = args
                                .get("workspaceId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let from_idx =
                                args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0);
                            let gid = *srv_state
                                .lock()
                                .await
                                .groups
                                .get(ws_id)
                                .expect("known workspace");
                            let all = srv_cloud
                                .fetch_ledger_events(&gid, 0, 128)
                                .await
                                .expect("sim ledger");
                            let total = all.events.len() as u64;
                            let start = (from_idx as usize).min(all.events.len());
                            let slice = &all.events[start..];
                            let records_hex: Vec<String> = slice
                                .iter()
                                .map(|ev| loro_e2ee::to_lower_hex(&ev.signed_event_cbor))
                                .collect();
                            let head_hash = all
                                .events
                                .last()
                                .map(|ev| {
                                    let h = hash_record_bytes(
                                        &ev.signed_event_cbor,
                                        &ProtocolProfile::LODY_V1,
                                    )
                                    .expect("hash");
                                    loro_e2ee::to_lower_hex(&h)
                                })
                                .unwrap_or_default();
                            json!({
                                "workspaceId": ws_id,
                                "genesisHash": loro_e2ee::to_lower_hex(&gid),
                                "checkpoint": { "headHash": head_hash, "length": total },
                                "startIndex": start,
                                "recordsHex": records_hex,
                                "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                                "nextCursor": null,
                            })
                        }
                        "e2eeMailbox:fetch" => {
                            let ws_id = args
                                .get("workspaceId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let epoch =
                                args.get("epoch").and_then(Value::as_u64).unwrap_or(0) as u32;
                            let supplied_cred =
                                args.get("credential").and_then(Value::as_str).unwrap_or("");
                            let (gid, expected_hash, dev_id) = {
                                let mut g = srv_state.lock().await;
                                g.fetched_creds
                                    .push((ws_id.to_string(), supplied_cred.to_string()));
                                let gid = *g.groups.get(ws_id).expect("ws gid");
                                let h = g.cred_hashes.get(&gid).cloned().expect("cred hash");
                                let d = *g.device_ids.get(&gid).expect("device_id");
                                (gid, h, d)
                            };
                            let cred_raw = loro_e2ee::from_hex(supplied_cred).expect("cred hex");
                            let got_hash = loro_e2ee::to_lower_hex(&Sha256::digest(&cred_raw));
                            assert_eq!(got_hash, expected_hash, "fetch credential hash mismatch");
                            let page = srv_cloud
                                .fetch_envelopes(&gid, &dev_id, None)
                                .await
                                .expect("fetch env");
                            let items: Vec<Value> = page
                                .envelopes
                                .into_iter()
                                .filter(|e| e.epoch == epoch)
                                .map(|e| {
                                    let r = envelope_routing(&e.envelope_cbor).expect("routing");
                                    json!({
                                        "sender": loro_e2ee::to_lower_hex(&r.sender_device_id),
                                        "frameHex": loro_e2ee::to_lower_hex(&e.envelope_cbor),
                                    })
                                })
                                .collect();
                            json!({ "items": items, "next": null })
                        }
                        "e2eeAccountPairing:publish" => {
                            let invs = args
                                .get("invitations")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            let mut delivered = Vec::new();
                            let mut g = srv_state.lock().await;
                            for inv in invs {
                                let ws = inv
                                    .get("workspaceId")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                let cred = inv
                                    .get("credential")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                delivered.push(ws.clone());
                                g.published_creds.push((ws, cred));
                            }
                            json!({ "status": "published", "deliveredWorkspaces": delivered })
                        }
                        "deviceAuth:listMyWorkspacesForCliToken" => {
                            json!({ "valid": true, "userId": "user-connected-multi", "workspaces": [] })
                        }
                        "e2eeWorkspaces:describe" => {
                            let ws_id = args
                                .get("workspaceId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let gid = *srv_state
                                .lock()
                                .await
                                .groups
                                .get(ws_id)
                                .expect("known workspace for describe");
                            let gid_hex = loro_e2ee::to_lower_hex(&gid);
                            json!({
                                "workspaceId": ws_id,
                                "contentMode": "e2ee",
                                "contentModeVersion": 1,
                                "cryptoOrgId": gid_hex,
                                "genesisHash": gid_hex,
                                "activation": "control-only",
                            })
                        }
                        other => panic!("unexpected path in loopback test: {other}"),
                    };

                    let resp_body =
                        serde_json::to_string(&json!({ "status": "success", "value": reply_val }))
                            .expect("resp json");
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        resp_body.len(),
                        resp_body
                    );
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let profile = ServerProfile {
            server_id: ServerId("test-connected-multi".to_string()),
            server_origin: origin.clone(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "test-connected-multi".to_string(),
                control_api_url: origin.clone(),
                auth_issuer_url: origin,
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([lody_ports::PlatformCapability::CloudSync]),
                    rpc_secret_v2: false,
                },
            },
            network: BackendNetworkPolicy::default(),
        };

        let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-connected-test".to_string()))
            .expect("open hub");
        let repo_client = hub.engine().connect_in_process(ClientOptions::default());
        let host_bridge: Arc<dyn ClientHostBridge> = Arc::new(TestHostBridge {
            token: "bearer-connected-multi".to_string(),
            kek: TestKekPort {
                blobs: Mutex::new(HashMap::new()),
            },
        });
        let e2ee_store: Arc<dyn E2eeStore> =
            Arc::new(SqliteE2eeStore::open(&dir.path().join("e2ee.sqlite3")).expect("sqlite"));
        let control_backend: Arc<dyn LodyControlBackend> = Arc::new(
            lody_backend::ConvexControlBackend::from_profile(
                profile.clone(),
                Some("bearer-connected-multi".to_string()),
                Arc::clone(&clock) as Arc<dyn ClockPort>,
            )
            .expect("control backend"),
        );

        let (client_rt, engine) =
            build_connected_client_runtime_with_engine(ConnectedClientRuntimeConfig {
                repo_client,
                control_backend,
                host_bridge,
                e2ee_store,
                e2ee_verifier: None,
                profile: profile.clone(),
                bearer_token: Some("bearer-connected-multi".to_string()),
                clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            });

        client_rt
            .start(ClientStartConfig {
                server_profile: profile.clone(),
                base_data_dir: dir.path().to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start connected client runtime");

        for (ws_name, peer_rt, gid) in &peer_groups {
            let ws = WorkspaceId(ws_name.clone());
            let gid_hex = hex::encode(gid);
            let init_reply = client_rt
                .execute(ClientCommand::E2ee {
                    action: "pair_initiate".to_string(),
                    workspace_id: ws.clone(),
                    payload: json!({
                        "genesisHash": gid_hex,
                        "memberId": hex::encode(member_id),
                    }),
                })
                .await
                .expect("pair_initiate");
            let pairing_code = match init_reply {
                ClientReply::Json { data, .. } => data["pairingCode"]
                    .as_str()
                    .expect("pairingCode")
                    .to_string(),
                ClientReply::Accepted => panic!("expected json"),
            };

            peer_rt
                .approve_pairing(&pairing_code)
                .await
                .expect("peer approve");
            let ep = peer_rt
                .rotate_epoch(RotationKind::PublishEpoch)
                .await
                .expect("peer rotate");
            assert_eq!(ep, 1);

            drop(
                client_rt
                    .execute(ClientCommand::E2ee {
                        action: "pair_complete".to_string(),
                        workspace_id: ws.clone(),
                        payload: json!({
                            "userId": hex::encode(user_id),
                            "memberId": hex::encode(member_id),
                        }),
                    })
                    .await
                    .expect("pair_complete"),
            );

            let sync_reply = client_rt
                .execute(ClientCommand::E2ee {
                    action: "sync_envelopes".to_string(),
                    workspace_id: ws,
                    payload: json!({}),
                })
                .await
                .expect("sync_envelopes through connected runtime");
            match sync_reply {
                ClientReply::Json { data, .. } => {
                    assert_eq!(data["installedEpochs"], json!([1]));
                    assert_eq!(data["state"]["phase"], "unlocked");
                }
                ClientReply::Accepted => panic!("expected json"),
            }
        }

        let fetched = hub_state.lock().await.fetched_creds.clone();
        let cred_alpha = fetched
            .iter()
            .find(|(w, _)| w == "ws-alpha")
            .expect("alpha cred")
            .1
            .clone();
        let cred_beta = fetched
            .iter()
            .find(|(w, _)| w == "ws-beta")
            .expect("beta cred")
            .1
            .clone();
        assert_ne!(
            cred_alpha, cred_beta,
            "each workspace must derive distinct credential"
        );

        // Multi-workspace pairing_publish via connected RuntimeDeviceCredentialResolver sends per-workspace credentials.
        let resolver: Arc<dyn lody_backend::DeviceCredentialResolver> =
            Arc::new(RuntimeDeviceCredentialResolver {
                engine: Arc::downgrade(&engine),
            });
        let publish_backend = lody_backend::ConvexE2eeBackend::from_profile_with_resolver(
            profile,
            "ws-alpha",
            Some("bearer-connected-multi".to_string()),
            resolver,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
        )
        .expect("publish backend");

        let multi_req = AccountPairingPublishRequest {
            lookup_id: "lookup-multi-conn".to_string(),
            approval_hex: "aa".repeat(32),
            approval_tag_hex: "bb".repeat(32),
            invitations: vec![
                AccountPairingInvitationDto {
                    workspace_id: "ws-alpha".to_string(),
                    device_id: None,
                    epoch: None,
                    genesis_hash: hex::encode(peer_groups[0].2),
                    admission_record_hex: None,
                    delivery: None,
                },
                AccountPairingInvitationDto {
                    workspace_id: "ws-beta".to_string(),
                    device_id: None,
                    epoch: None,
                    genesis_hash: hex::encode(peer_groups[1].2),
                    admission_record_hex: None,
                    delivery: None,
                },
            ],
        };
        publish_backend
            .pairing_publish(multi_req.clone())
            .await
            .expect("multi-workspace publish");
        let published = hub_state.lock().await.published_creds.clone();
        assert_eq!(
            published,
            vec![
                ("ws-alpha".to_string(), cred_alpha),
                ("ws-beta".to_string(), cred_beta),
            ]
        );

        // Locking ws-beta fails closed instead of leaking or reusing ws-alpha's credential.
        drop(
            client_rt
                .execute(ClientCommand::E2ee {
                    action: "lock".to_string(),
                    workspace_id: WorkspaceId("ws-beta".to_string()),
                    payload: json!({}),
                })
                .await
                .expect("lock ws-beta"),
        );
        assert!(matches!(
            publish_backend.pairing_publish(multi_req).await,
            Err(BackendError::Unauthorized(_))
        ));

        server_task.abort();
    }
}
