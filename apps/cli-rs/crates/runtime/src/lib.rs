#![forbid(unsafe_code)]
#![deny(clippy::await_holding_lock)]

mod acp_helpers;
pub mod actor;
mod attachments;
pub mod automation_runner;
pub mod e2ee_gateway;
mod finalize_runner;
pub mod github_poller;
mod kernel_action_exec;
pub mod lock;
mod loro_cancel;
mod loro_prompt_blocks;
#[cfg(test)]
mod loro_runner_tests;
mod loro_session_runner;
mod loro_workdir;
pub mod machine_monitor;
mod mcp_mounts;
pub mod pr_poller_runner;
mod project_ops;
pub mod pty;
pub mod remote_sync_runner;
mod roost_history;
pub mod schedule_runner;
mod session_history_sink;
pub mod sorbet_bridge;
pub mod system_effects;
pub mod task_scope;
pub mod workspace;
mod workspace_bundle;

pub use e2ee_gateway::{
    AuthorizedRemoteE2eeRequest, E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway,
    E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    UnavailableE2eeWorkspaceTrust,
};
pub use github_poller::HttpGithubPollerClient;
pub use pty::PortablePtyManager;
pub use sorbet_bridge::{
    DaemonStoreMirrorSink, SORBET_MIRROR_STAMP_RENEWAL_MS, assert_json_has_no_secret_fields,
    assert_sorbet_mirror_has_no_secrets, sorbet_rpc_secret_context,
};
pub use system_effects::{SystemClock, SystemIdGenerator};

use acp_helpers::{
    build_acp_capability_cache_entry, normalize_auth_methods_json, parse_agent_config_record,
};

pub use actor::{
    ChildAdmissionGrant, ControlCommand, ParentDelegationTarget, SessionHandle,
    SessionSpawnOptions, spawn_session_actor,
};
use automation_runner::{
    ManagedRunRegistry, resolve_contained_workdir, tick_workspace_automations,
};
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, AttachedWorkspaceView, CapabilitySet,
    CustomCommandSpec, DaemonStatusView, HistoryTurnRecord, LocalProjectId, MachineId,
    McpHttpEndpointConfig, PortError, PortErrorKind, PortResult, ProfileId, ScheduleEditPatch,
    SessionId, SessionRuntimeStatus, StorageLeaseMode, TerminalEventSink, TurnId, UserId,
    VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode, enforce_command_policy,
    enforce_query_policy,
};
use lody_kernel::{ChildRejectReason, SessionPhase};
use lody_ports::{
    AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress, AcpBinaryProgress, AcpCapabilityRefreshOutcome,
    AcpCapabilityRefreshRequest, AcpLauncherPort, AdmittedTurnInput, AgentConfigRecord,
    ArtifactRegistryPort, AutomationProgramContext, AutomationSandboxPort, AutomationStorePort,
    AutomationWorkspaceScope, BackendPort, ClockPort, DataPlaneSyncPort, DiffStorePort, EnginePort,
    ErrorCode, GithubPollerClientPort, HistoryPort, IdGeneratorPort, InboxCategory, InboxStorePort,
    MachineIdentityPort, MachineMonitorSampler, McpServerMount, PrPollerStorePort,
    PreviewCandidateRecord, ProjectStorePort, PtyPort, ScheduleLedgerPort, ScheduleProposalInput,
    ScheduleRepoPort, SessionAttachmentPort, SessionHistoryRpcPort, SessionLiveStatus,
    StorageLeasePort, TerminalOpenSpec, WorkspaceBundlePort, WorktreePort,
    validate_schedule_identifier, validate_schedule_prompt, validate_schedule_rule,
    validate_schedule_title,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::RwLock;
pub use pr_poller_runner::{PrPollPassSummary, PrPollTargetSpec, poll_github_targets};
pub use remote_sync_runner::{
    DEFAULT_CLOUD_REMOTE_ID, WorkspaceRemoteSyncState, tick_workspace_remote_sync,
};
use schedule_runner::tick_workspace_schedules;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
pub use task_scope::{ShutdownReport, TaskScope, TaskSpawner};
use tokio::sync::{Notify, Semaphore};
use tokio_util::sync::CancellationToken;
use workspace::{DetachCompletionGuard, shutdown_drained_workspaces, spawn_workspace_supervisor};
pub use workspace::{
    DetachDisposition, DrainedWorkspace, FleetWorkspaceTable, SupervisorResources, WorkspaceMount,
};

const DEFAULT_SETTLING_TIMEOUT: Duration = Duration::from_secs(5);

#[allow(clippy::disallowed_methods)]
fn permission_timeout_from_env() -> Duration {
    std::env::var("LODY_TEST_PERMISSION_TIMEOUT_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .map(Duration::from_millis)
        .unwrap_or_else(|| Duration::from_millis(lody_kernel::DEFAULT_PERMISSION_TIMEOUT_MS))
}

pub type AgentEnvBuilder = dyn Fn(&Path) -> BTreeMap<String, String> + Send + Sync;
pub type TerminalEnvBuilder = dyn Fn(&str) -> BTreeMap<String, String> + Send + Sync;
pub type McpStdioMountBuilder =
    dyn Fn(&SessionId, &WorkspaceId, &MachineId, &Path) -> Option<McpServerMount> + Send + Sync;

pub struct DaemonDependencies {
    pub machine_id: MachineId,
    pub identity: Arc<dyn MachineIdentityPort>,
    pub default_cwd: PathBuf,
    pub shell_command: (String, Vec<String>),
    pub agent_env_builder: Arc<AgentEnvBuilder>,
    pub terminal_env_builder: Arc<TerminalEnvBuilder>,
    pub storage_lease_mode: StorageLeaseMode,
    pub storage_lease: Option<Arc<dyn StorageLeasePort>>,
    pub engine: Arc<dyn EnginePort>,
    pub history: Arc<dyn HistoryPort>,
    pub inbox: Arc<dyn InboxStorePort>,
    pub projects: Arc<dyn ProjectStorePort>,
    pub schedule_repo: Arc<dyn ScheduleRepoPort>,
    pub schedule_ledger: Arc<dyn ScheduleLedgerPort>,
    pub automation_store: Arc<dyn AutomationStorePort>,
    pub automation_sandbox: Arc<dyn AutomationSandboxPort>,
    pub pr_poller_store: Arc<dyn PrPollerStorePort>,
    pub github_poller: Arc<dyn GithubPollerClientPort>,
    pub diff_store: Arc<dyn DiffStorePort>,
    pub artifacts: Arc<dyn ArtifactRegistryPort>,
    pub acp: Arc<dyn AcpLauncherPort>,
    pub pty: Arc<dyn PtyPort>,
    pub worktree: Arc<dyn WorktreePort>,
    pub backend: Option<Arc<dyn BackendPort>>,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
}

#[derive(Clone)]
pub struct DaemonRuntime {
    pub(crate) deps: Arc<DaemonDependencies>,
    machine_monitor: Arc<dyn MachineMonitorSampler>,
    roost_history: Arc<roost_history::RoostHistoryService>,
    attachments: Arc<attachments::LocalSessionAttachmentStore>,
    project_catalog_data_dir: Option<PathBuf>,
    workspace_bundle: Arc<workspace_bundle::LocalWorkspaceBundleService>,
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    data_plane_slot: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    push_sink_slot: Arc<RwLock<Option<Arc<dyn lody_ports::DataPlanePushSink>>>>,
    store_mirror_sink: Arc<DaemonStoreMirrorSink>,
    store_mirror_sub: Arc<parking_lot::Mutex<Option<lody_agent::StoreMirrorSubscription>>>,
    e2ee_gateway: Arc<E2eeRemoteRpcGateway>,
    loro_runner: Option<loro_session_runner::LoroSessionRunner>,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    acp_start_semaphore: Arc<Semaphore>,
    root_scope: Arc<parking_lot::Mutex<Option<TaskScope>>>,
    root_cancel: CancellationToken,
    workspaces: Arc<RwLock<FleetWorkspaceTable>>,
    archived_sessions: Arc<RwLock<BTreeSet<(WorkspaceId, SessionId)>>>,
    preview_candidates: Arc<RwLock<BTreeMap<(WorkspaceId, SessionId), PreviewCandidateRecord>>>,
    settling_timeout: Duration,
    permission_timeout: Duration,
    cancel_drain_timeout: Duration,
    owned_tokio: Option<Arc<tokio::runtime::Runtime>>,
}

pub(crate) fn ignore_unwired(res: PortResult<()>) -> PortResult<()> {
    match res {
        Ok(()) => Ok(()),
        Err(err) if err.kind == PortErrorKind::Unavailable => Ok(()),
        Err(err) => Err(err),
    }
}

impl DaemonRuntime {
    pub fn new(deps: DaemonDependencies) -> Self {
        Self::with_settling_timeout(deps, DEFAULT_SETTLING_TIMEOUT)
    }

    pub fn with_settling_timeout(deps: DaemonDependencies, settling_timeout: Duration) -> Self {
        let max_starts = deps.acp.max_concurrent_starts().max(1);
        let owned_tokio = tokio::runtime::Handle::try_current().err().and_then(|_| {
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .ok()
                .map(Arc::new)
        });
        let machine_monitor: Arc<dyn MachineMonitorSampler> =
            Arc::new(machine_monitor::HostMachineMonitorSampler::new(
                deps.machine_id.0.clone(),
                Arc::clone(&deps.clock),
                Arc::clone(&deps.ids),
            ));
        let roost_history = Arc::new(roost_history::RoostHistoryService::new());
        let attachments = Arc::new(attachments::LocalSessionAttachmentStore::new(
            deps.machine_id.0.clone(),
            std::env::temp_dir().join("lody-attachments"),
            Arc::clone(&deps.clock),
            Arc::clone(&deps.ids),
        ));
        let workspace_bundle = Arc::new(workspace_bundle::LocalWorkspaceBundleService::new(
            deps.machine_id.0.clone(),
            Arc::clone(&deps.clock),
        ));
        let root_scope = TaskScope::root("daemon_runtime");
        let root_cancel = root_scope.token().clone();
        let deps = Arc::new(deps);
        let workspaces = Arc::new(RwLock::new(FleetWorkspaceTable::default()));
        let data_plane_slot = Arc::new(RwLock::new(None));
        let push_sink_slot = Arc::new(RwLock::new(None));
        let store_mirror_sink = Arc::new(DaemonStoreMirrorSink::new(
            deps.machine_id.clone(),
            Arc::clone(&deps.clock),
            Arc::clone(&workspaces),
            Arc::clone(&data_plane_slot),
            Arc::clone(&push_sink_slot),
        ));
        let e2ee_gateway = Arc::new(E2eeRemoteRpcGateway::new(
            deps.machine_id.clone(),
            Arc::clone(&deps.clock),
            Arc::clone(&deps.engine),
            Arc::clone(&data_plane_slot),
            Arc::new(UnavailableE2eeWorkspaceTrust),
            Arc::new(lody_agent::UnavailableSorbetControl),
            Arc::clone(&store_mirror_sink),
        ));
        Self {
            deps,
            machine_monitor,
            roost_history,
            attachments,
            project_catalog_data_dir: None,
            workspace_bundle,
            data_plane: None,
            data_plane_slot,
            push_sink_slot,
            store_mirror_sink,
            store_mirror_sub: Arc::new(parking_lot::Mutex::new(None)),
            e2ee_gateway,
            loro_runner: None,
            mcp_endpoint: Arc::new(RwLock::new(None)),
            mcp_stdio_mount_builder: None,
            acp_start_semaphore: Arc::new(Semaphore::new(max_starts)),
            root_scope: Arc::new(parking_lot::Mutex::new(Some(root_scope))),
            root_cancel,
            workspaces,
            archived_sessions: Arc::new(RwLock::new(BTreeSet::new())),
            preview_candidates: Arc::new(RwLock::new(BTreeMap::new())),
            settling_timeout,
            permission_timeout: permission_timeout_from_env(),
            cancel_drain_timeout: Duration::from_millis(
                lody_kernel::DEFAULT_CANCEL_DRAIN_TIMEOUT_MS,
            )
            .min(settling_timeout.max(Duration::from_millis(50))),
            owned_tokio,
        }
    }

    pub fn with_permission_timeout(mut self, timeout: Duration) -> Self {
        self.permission_timeout = timeout;
        if let Some(runner) = &self.loro_runner {
            runner.set_permission_timeout(timeout);
        }
        self
    }

    pub fn with_data_dir(mut self, data_dir: PathBuf) -> Self {
        self.attachments.set_data_dir(data_dir.clone());
        self.project_catalog_data_dir = Some(data_dir.clone());
        if let Some(runner) = self.loro_runner.take() {
            self.loro_runner = Some(runner.with_data_dir(Some(data_dir)));
        }
        self
    }

    fn build_loro_runner(
        &self,
        data_plane: Arc<dyn DataPlaneSyncPort>,
    ) -> loro_session_runner::LoroSessionRunner {
        let runner = loro_session_runner::LoroSessionRunner::new(
            Arc::clone(&self.deps),
            data_plane,
            Arc::clone(&self.attachments) as Arc<dyn SessionAttachmentPort>,
            Arc::clone(&self.mcp_endpoint),
            self.mcp_stdio_mount_builder.clone(),
            self.settling_timeout,
            self.permission_timeout,
            self.cancel_drain_timeout,
        )
        .with_data_dir(self.project_catalog_data_dir.clone());
        let roost_cb = Arc::clone(&self.roost_history);
        runner.set_roost_mutated_callback(Arc::new(move |ws, sid| {
            roost_cb.notify_external_change(ws, &SessionId(sid.to_string()));
        }));
        let runner_for_roost = runner.clone();
        self.roost_history
            .attach_dispatch_notifier(Arc::new(move |ws, sid| {
                runner_for_roost.notify_room_changed(
                    ws,
                    &lody_ports::DataPlaneRoom::Doc {
                        doc_id: format!("session-{sid}"),
                    },
                );
            }));
        runner
    }

    pub fn with_data_plane(mut self, data_plane: Arc<dyn DataPlaneSyncPort>) -> Self {
        self.roost_history
            .attach_data_plane(Arc::clone(&data_plane));
        self.workspace_bundle
            .attach_data_plane(Arc::clone(&data_plane));
        *self.data_plane_slot.write() = Some(Arc::clone(&data_plane));
        let runner = self.build_loro_runner(Arc::clone(&data_plane));
        self.data_plane = Some(data_plane);
        self.loro_runner = Some(runner);
        self
    }

    pub fn with_sorbet_control(self, sorbet: Arc<dyn lody_agent::SorbetControlPort>) -> Self {
        self.e2ee_gateway.set_sorbet_control(sorbet);
        self
    }

    pub fn with_e2ee_trust(self, trust: Arc<dyn E2eeWorkspaceTrustPort>) -> Self {
        self.e2ee_gateway.set_trust_port(trust);
        self
    }

    pub fn with_e2ee_remote_control(self, enabled: bool) -> Self {
        self.e2ee_gateway.set_remote_control_enabled(enabled);
        self
    }

    pub fn store_mirror_sink(&self) -> &Arc<DaemonStoreMirrorSink> {
        &self.store_mirror_sink
    }

    pub fn e2ee_gateway(&self) -> &Arc<E2eeRemoteRpcGateway> {
        &self.e2ee_gateway
    }

    pub async fn start_sorbet_store_mirror(&self) -> PortResult<()> {
        let sorbet = self.e2ee_gateway.sorbet_control();
        let sink: Arc<dyn lody_agent::StoreMirrorSink> = Arc::clone(&self.store_mirror_sink) as _;
        let sub = sorbet.subscribe_store_mirror(Arc::clone(&sink)).await?;
        *self.store_mirror_sub.lock() = Some(sub);
        if let Some(mirror) = sorbet.read_store_mirror().await? {
            sink.on_store_mirror_changed(mirror);
        }
        Ok(())
    }

    pub async fn execute_remote_e2ee_rpc_async(
        &self,
        request: lody_app::RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        self.e2ee_gateway.authorize_and_execute_async(request).await
    }

    pub fn with_mcp_stdio_mount_builder(mut self, builder: Arc<McpStdioMountBuilder>) -> Self {
        self.mcp_stdio_mount_builder = Some(builder);
        if let Some(dp) = self.data_plane.clone() {
            self.loro_runner = Some(self.build_loro_runner(dp));
        }
        self
    }

    pub fn is_connected_composition(&self) -> bool {
        self.deps.backend.is_some()
    }

    pub fn capabilities(&self) -> CapabilitySet {
        match &self.deps.backend {
            Some(backend) => backend.capabilities().clone(),
            None => CapabilitySet::local_only(),
        }
    }

    pub fn session_handle(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<SessionHandle> {
        let stale_ws: WorkspaceId = {
            let guard = self.workspaces.read();
            if workspace_id.0.is_empty() || workspace_id.0 == "*" {
                match guard.find_session_by_id(session_id) {
                    Some((ws_id, handle)) if handle.is_closed() => ws_id,
                    Some((_, handle)) => return Some(handle),
                    None => return None,
                }
            } else {
                match guard.get_session(workspace_id, session_id) {
                    Some(handle) if handle.is_closed() => workspace_id.clone(),
                    Some(handle) => return Some(handle),
                    None => return None,
                }
            }
        };
        let mut guard = self.workspaces.write();
        if let Some(live) = guard
            .get_session(&stale_ws, session_id)
            .filter(|h| !h.is_closed())
        {
            return Some(live);
        }
        guard.remove_session_if_closed(&stale_ws, session_id);
        None
    }

    fn ensure_not_shutting_down(&self) -> PortResult<()> {
        if self.root_cancel.is_cancelled() || self.root_scope.lock().is_none() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "runtime is shutting down",
            ));
        }
        Ok(())
    }

    pub async fn is_session_gc_protected(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        now_ms: u64,
    ) -> bool {
        let Some(handle) = self.session_handle(workspace_id, session_id) else {
            return false;
        };
        let Ok((phase, live_out_of_turn)) = handle.inspect_status(now_ms).await else {
            return false;
        };
        !matches!(phase, SessionPhase::Idle { .. }) || live_out_of_turn
    }

    fn resolve_project_workspace(
        &self,
        requested: Option<&WorkspaceId>,
    ) -> PortResult<(WorkspaceId, String)> {
        project_ops::resolve_project_workspace(
            self.project_catalog_data_dir.as_deref(),
            self.workspaces.read().list_views(),
            requested,
        )
    }

    fn register_workspace_project(
        &self,
        workspace_id: &WorkspaceId,
        name: &str,
        root_path: &Path,
    ) -> PortResult<AppResponse> {
        let git_summary = self.deps.worktree.inspect_git_summary(root_path);
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let mut record = project_ops::with_project_store(&self.deps, workspace_id, |store| {
            store.register_project_at(name, root_path, now_ms)
        })?;
        self.notify_project_catalog_changed(workspace_id);
        if record.git_summary.is_none() {
            record.git_summary = Some(git_summary);
        }
        Ok(AppResponse::ProjectRegistered(record))
    }

    fn notify_project_catalog_changed(&self, workspace_id: &WorkspaceId) {
        if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(
                &workspace_id.0,
                lody_ports::DataPlaneRoom::FlockDoc {
                    flock_doc_id: format!("{}:mf:{}", workspace_id.0, self.deps.machine_id.0),
                },
            );
        }
    }

    fn resolve_project_root_for_query(
        &self,
        workspace_id: &WorkspaceId,
        local_project_id: Option<&LocalProjectId>,
        explicit_root: Option<PathBuf>,
    ) -> PortResult<PathBuf> {
        if let Some(root) = explicit_root {
            return Ok(root);
        }
        if let Some(pid) = local_project_id {
            match project_ops::with_project_store(&self.deps, workspace_id, |store| {
                store.get_project(pid)
            }) {
                Ok(Some(rec)) => return Ok(rec.root_path),
                Ok(None) => {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        format!("local project '{}' not found", pid.0),
                    ));
                }
                Err(err) => return Err(err),
            }
        }
        Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing localProjectId or rootPath",
        ))
    }

    pub(crate) fn resolve_workspace_mode(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode> {
        match self.deps.engine.read_workspace_security_mode(workspace_id) {
            Ok(mode) => Ok(mode),
            Err(err)
                if err.kind == PortErrorKind::Unavailable
                    && !self.deps.engine.is_connected()
                    && workspace_id.0 == "local" =>
            {
                Ok(WorkspaceSecurityMode::Plaintext)
            }
            Err(err) => Err(err),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn prepare_host_admitted_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn_id: &TurnId,
        category: InboxCategory,
        verified_requester: UserId,
        prompt_text: String,
        adapter_id: String,
    ) -> PortResult<AdmittedTurnInput> {
        let mode = self.resolve_workspace_mode(workspace_id)?;
        match mode {
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Unavailable,
                "WORKSPACE_SECURITY_MODE_UNKNOWN",
            )),
            WorkspaceSecurityMode::Plaintext => Ok(AdmittedTurnInput {
                mcp_server_ids: Vec::new(),
                workspace_id: workspace_id.clone(),
                session_id: session_id.clone(),
                turn_id: turn_id.clone(),
                category,
                verified_requester,
                prompt_text,
                adapter_id,
                custom_acp: None,
                signed_intent_verified: true,
                signature_hex: None,
            }),
            WorkspaceSecurityMode::Encrypted { .. } => {
                let signed = self
                    .deps
                    .engine
                    .sign_machine_turn_intent(&lody_ports::MachineSignTurnRequest {
                        workspace_id: workspace_id.clone(),
                        session_id: session_id.clone(),
                        target_machine_id: self.deps.machine_id.clone(),
                        turn_id: turn_id.clone(),
                        prompt_text: prompt_text.clone(),
                        adapter_id: adapter_id.clone(),
                    })
                    .map_err(|_| {
                        PortError::machine_signing_unavailable("E2EE_MACHINE_SIGNING_UNAVAILABLE")
                    })?;
                if signed.signature_hex.trim().is_empty() {
                    return Err(PortError::machine_signing_unavailable(
                        "E2EE_MACHINE_SIGNING_UNAVAILABLE",
                    ));
                }
                Ok(AdmittedTurnInput {
                    mcp_server_ids: Vec::new(),
                    workspace_id: workspace_id.clone(),
                    session_id: session_id.clone(),
                    turn_id: turn_id.clone(),
                    category,
                    verified_requester,
                    prompt_text,
                    adapter_id,
                    custom_acp: None,
                    signed_intent_verified: true,
                    signature_hex: Some(signed.signature_hex),
                })
            }
        }
    }

    pub fn attach_workspace(
        &self,
        workspace_id: &WorkspaceId,
        explicit_mode: Option<WorkspaceSecurityMode>,
    ) -> PortResult<AttachedWorkspaceView> {
        let mode = match explicit_mode {
            Some(m) => m,
            None => self.resolve_workspace_mode(workspace_id)?,
        };
        self.ensure_not_shutting_down()?;
        let view = self
            .workspaces
            .write()
            .attach(workspace_id, mode, &self.root_cancel)?;
        self.ensure_workspace_supervisor(workspace_id);
        Ok(view)
    }

    fn ensure_workspace_supervisor(&self, workspace_id: &WorkspaceId) {
        if self.deps.storage_lease_mode != StorageLeaseMode::OnlineHost
            || tokio::runtime::Handle::try_current().is_err()
            || self.root_cancel.is_cancelled()
        {
            return;
        }
        let mut guard = self.workspaces.write();
        let Some(mount) = guard.get_mut(workspace_id) else {
            return;
        };
        if mount.supervisor_is_alive() {
            return;
        }
        let Some(resources) = mount.supervisor_resources() else {
            return;
        };
        let abort = spawn_workspace_supervisor(self.clone(), workspace_id.clone(), resources);
        mount.set_supervisor_abort(abort);
    }

    fn wake_workspace_supervisor(&self, workspace_id: &WorkspaceId) {
        if self.workspaces.read().get(workspace_id).is_none() {
            return;
        }
        self.ensure_workspace_supervisor(workspace_id);
        let wake_opt = self
            .workspaces
            .read()
            .get(workspace_id)
            .and_then(|m| m.supervisor_wake().cloned());
        if let Some(wake) = wake_opt {
            wake.notify_one();
        }
    }

    #[allow(clippy::type_complexity)]
    fn managed_runs_for_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<(
        TaskSpawner,
        Arc<ManagedRunRegistry>,
        Arc<parking_lot::Mutex<std::collections::HashSet<String>>>,
        Arc<Notify>,
    )> {
        self.workspaces.read().get(workspace_id).and_then(|m| {
            Some((
                m.spawner()?,
                Arc::clone(m.managed_runs()?),
                Arc::clone(m.active_automation_checks()?),
                Arc::clone(m.supervisor_wake()?),
            ))
        })
    }

    fn erase_local_workspace_stores(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.archived_sessions
            .write()
            .retain(|(ws, _)| ws != workspace_id);
        ignore_unwired(
            self.deps
                .engine
                .remove_workspace_remote(workspace_id, DEFAULT_CLOUD_REMOTE_ID),
        )?;
        self.deps.inbox.erase_workspace_inbox(workspace_id)?;
        self.deps.diff_store.erase_workspace_diffs(workspace_id)?;
        ignore_unwired(
            self.deps
                .schedule_ledger
                .erase_workspace_ledger(workspace_id),
        )?;
        ignore_unwired(self.deps.automation_store.erase_workspace_store(
            &AutomationWorkspaceScope {
                machine_id: self.deps.machine_id.clone(),
                workspace_id: workspace_id.clone(),
            },
        ))?;
        ignore_unwired(
            self.deps
                .pr_poller_store
                .clear_workspace_state(workspace_id),
        )?;
        ignore_unwired(self.deps.history.erase_workspace_turns(workspace_id))
    }

    pub async fn detach_workspace(
        &self,
        workspace_id: &WorkspaceId,
        erase_local_state: bool,
    ) -> PortResult<usize> {
        self.store_mirror_sink.unregister_workspace(workspace_id);
        self.e2ee_gateway.invalidate_machine_sharing_cache();
        let disposition = self.workspaces.write().begin_detach(workspace_id);

        match disposition {
            DetachDisposition::Absent => {
                if erase_local_state {
                    self.erase_local_workspace_stores(workspace_id)?;
                }
                Ok(0)
            }
            DetachDisposition::JoinedInFlight(mut done) => {
                if done.wait_for(|v| *v).await.is_err() {
                    lody_telemetry::tracing::debug!("runtime.detach_joined_sender_dropped");
                }
                Ok(0)
            }
            DetachDisposition::Started {
                session_ids,
                sessions,
                scope,
                managed_runs,
                done_tx,
            } => {
                let _completion_guard = DetachCompletionGuard {
                    workspaces: &self.workspaces,
                    workspace_id,
                    done_tx: Some(done_tx),
                };
                let drained = sessions.len();
                managed_runs.stop_all();
                for sid in &session_ids {
                    self.deps.pty.close_session_terminals(sid);
                }
                for handle in sessions {
                    handle.shutdown().await;
                }
                scope
                    .shutdown(self.settling_timeout.max(self.cancel_drain_timeout))
                    .await;

                let erase_res = if erase_local_state {
                    self.erase_local_workspace_stores(workspace_id)
                } else {
                    Ok(())
                };

                drop(_completion_guard);
                erase_res?;
                Ok(drained)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn ensure_session_actor(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        depth: u8,
        local_project_id: Option<LocalProjectId>,
        explicit_project_root: Option<PathBuf>,
        explicit_base_branch: Option<String>,
        use_worktree: bool,
        custom_acp: Option<CustomCommandSpec>,
        parent_delegation: Option<ParentDelegationTarget>,
    ) -> PortResult<SessionHandle> {
        if let Some(existing) = self.session_handle(workspace_id, session_id) {
            return Ok(existing);
        }
        if self.is_session_archived(workspace_id, session_id) {
            return Err(PortError::session_archived(&session_id.0));
        }

        let engine_mode = self.resolve_workspace_mode(workspace_id)?;
        let project_root = match explicit_project_root {
            Some(explicit) => Some(explicit),
            None => match &local_project_id {
                Some(pid) => {
                    match project_ops::get_session_project(&self.deps, workspace_id, pid) {
                        Ok(opt) => opt.map(|r| r.root_path),
                        Err(err) if err.kind == PortErrorKind::Unavailable => None,
                        Err(err) => return Err(err),
                    }
                }
                None => None,
            },
        };

        let base_branch = explicit_base_branch
            .and_then(|b| {
                let trimmed = b.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_string())
            })
            .or_else(|| {
                if !use_worktree {
                    return None;
                }
                self.deps
                    .engine
                    .read_session_meta(workspace_id, session_id)
                    .ok()
                    .flatten()
                    .and_then(|m| m.base_branch)
            });

        let initial_inbox_paused = if self.deps.engine.is_connected() {
            self.deps
                .engine
                .read_session_meta(workspace_id, session_id)
                .ok()
                .flatten()
                .is_some_and(|m| m.queue_paused)
        } else {
            false
        };

        let mut guard = self.workspaces.write();
        if guard.get_mut(workspace_id).is_none() {
            if guard.is_detaching(workspace_id) {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "workspace is currently detaching",
                ));
            }
            self.ensure_not_shutting_down()?;
            drop(guard.attach(workspace_id, engine_mode, &self.root_cancel)?);
        }
        let mount = guard.get_mut(workspace_id).ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "workspace is currently detaching",
            )
        })?;
        if let Some(existing) = mount.session(session_id) {
            if !existing.is_closed() {
                return Ok(existing.clone());
            }
            mount.remove_session(session_id);
        }
        if self
            .archived_sessions
            .read()
            .contains(&(workspace_id.clone(), session_id.clone()))
        {
            return Err(PortError::session_archived(&session_id.0));
        }

        let spawner = mount.spawner().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "workspace is currently detaching",
            )
        })?;
        let workspace_encrypted = matches!(
            mount.security_mode(),
            WorkspaceSecurityMode::Encrypted { .. }
        );
        let supervisor_wake = mount.supervisor_wake().cloned();
        let handle = spawn_session_actor(
            SessionSpawnOptions {
                workspace_id: workspace_id.clone(),
                session_id: session_id.clone(),
                workspace_encrypted,
                initial_inbox_paused,
                depth,
                local_project_id,
                project_root,
                base_branch,
                use_worktree,
                custom_acp,
                parent_delegation,
                settling_timeout: self.settling_timeout,
                permission_timeout: self.permission_timeout,
                cancel_drain_timeout: self.cancel_drain_timeout,
                supervisor_wake,
            },
            Arc::clone(&self.deps),
            &spawner,
            Arc::clone(&self.mcp_endpoint),
            self.mcp_stdio_mount_builder.clone(),
            Arc::clone(&self.acp_start_semaphore),
            self.data_plane.clone(),
        );
        mount.insert_session(session_id.clone(), handle.clone());
        drop(guard);
        self.ensure_workspace_supervisor(workspace_id);
        Ok(handle)
    }

    #[allow(clippy::too_many_arguments)]
    async fn admit_turn_and_wake(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        turn_id: TurnId,
        depth: u8,
        local_project_id: Option<LocalProjectId>,
        explicit_project_root: Option<PathBuf>,
        explicit_base_branch: Option<String>,
        use_worktree: bool,
        adapter_id: String,
        custom_acp: Option<CustomCommandSpec>,
        parent_delegation: Option<ParentDelegationTarget>,
        mcp_server_ids: Vec<String>,
        prompt: String,
    ) -> PortResult<AppResponse> {
        if self.is_session_archived(&workspace_id, &session_id) {
            return Err(PortError::session_archived(&session_id.0));
        }
        if let Some(existing) = self.session_handle(&workspace_id, &session_id)
            && matches!(existing.inspect_phase().await, Ok(SessionPhase::Archived))
        {
            return Err(PortError::session_archived(&session_id.0));
        }
        let requester = self.resolve_session_dispatch_requester(caller).await?;
        let signed_intent_verified = matches!(
            caller,
            VerifiedPrincipal::LocalHost { .. }
                | VerifiedPrincipal::AgentSession { .. }
                | VerifiedPrincipal::EncryptedMember { .. }
        );
        self.deps.inbox.admit_turn(&AdmittedTurnInput {
            workspace_id: workspace_id.clone(),
            session_id: session_id.clone(),
            turn_id: turn_id.clone(),
            category: InboxCategory::Human,
            verified_requester: requester.clone(),
            prompt_text: prompt.clone(),
            adapter_id,
            custom_acp: custom_acp.clone(),
            mcp_server_ids,
            signed_intent_verified,
            signature_hex: None,
        })?;

        match self
            .deps
            .history
            .is_user_turn_durable(&workspace_id, &session_id, &turn_id)
        {
            Ok(false) => {
                ignore_unwired(self.deps.history.upsert_turn_record(
                    &workspace_id,
                    &session_id,
                    &HistoryTurnRecord {
                        turn_id: turn_id.clone(),
                        author_user_id: Some(requester.clone()),
                        user_prompt: prompt,
                        assistant_blocks: Vec::new(),
                        outcome: None,
                    },
                ))?;
            }
            Ok(true) => {}
            Err(err) if err.kind == PortErrorKind::Unavailable => {}
            Err(err) => return Err(err),
        }

        if self.deps.engine.is_connected() {
            match self
                .deps
                .engine
                .read_session_meta(&workspace_id, &session_id)
            {
                Ok(Some(mut meta)) => {
                    meta.queue_paused = false;
                    meta.latest_user_msg_id = Some(turn_id.clone());
                    if meta.local_project_id.is_none() {
                        meta.local_project_id = local_project_id.clone();
                    }
                    if meta.base_branch.is_none() {
                        meta.base_branch = explicit_base_branch.clone();
                    }
                    self.deps
                        .engine
                        .upsert_session_meta(&meta)
                        .log_warn_if_err("runtime.upsert_session_meta");
                }
                Ok(None) => {
                    let root_sid = parent_delegation
                        .as_ref()
                        .map(|p| p.parent_session_id.clone())
                        .unwrap_or_else(|| session_id.clone());
                    self.deps
                        .engine
                        .upsert_session_meta(&lody_ports::SessionMetaSnapshot {
                            workspace_id: workspace_id.clone(),
                            session_id: session_id.clone(),
                            root_session_id: root_sid,
                            owner_user_id: requester.clone(),
                            owner_machine_id: self.deps.machine_id.clone(),
                            deleted: false,
                            local_project_id: local_project_id.clone(),
                            base_branch: explicit_base_branch.clone(),
                            title: None,
                            status: lody_ports::SessionRunStatus::Running,
                            queue_paused: false,
                            queued_count: 0,
                            agent_config_id: None,
                            agent_config_fingerprint: None,
                            latest_user_msg_id: Some(turn_id.clone()),
                            last_handled_user_msg_id: None,
                            linked_pull_requests: Vec::new(),
                        })
                        .log_warn_if_err("runtime.upsert_initial_session_meta");
                }
                Err(_) => {}
            }
        }

        let handle = self.ensure_session_actor(
            &workspace_id,
            &session_id,
            depth,
            local_project_id,
            explicit_project_root,
            explicit_base_branch,
            use_worktree,
            custom_acp,
            parent_delegation,
        )?;
        handle.wake_inbox().await?;

        Ok(AppResponse::SessionAccepted {
            session_id,
            turn_id,
        })
    }

    async fn resolve_terminal_cwd(&self, session_id: &SessionId) -> PortResult<PathBuf> {
        let attached_views = self.workspaces.read().list_views();
        let loro_workspaces = self
            .loro_runner
            .as_ref()
            .map(loro_session_runner::LoroSessionRunner::known_workspace_ids)
            .unwrap_or_default();
        let candidates = loro_workdir::collect_terminal_candidate_workspaces(
            self.project_catalog_data_dir.as_deref(),
            attached_views,
            loro_workspaces,
        );
        if let Some(dp) = &self.data_plane
            && let Some(res) = loro_workdir::resolve_loro_terminal_cwd_from_data_plane(
                &self.deps,
                dp,
                self.project_catalog_data_dir.as_deref(),
                &candidates,
                session_id,
                |ws| {
                    self.loro_runner
                        .as_ref()
                        .is_some_and(|r| r.is_session_archived(ws, &session_id.0))
                },
                |ws| {
                    self.archived_sessions
                        .read()
                        .contains(&(ws.clone(), session_id.clone()))
                },
            )
            .await
        {
            return res;
        }
        let handle_opt = self.workspaces.read().find_session_by_id(session_id);
        if let Some((ws, handle)) = handle_opt {
            if self
                .archived_sessions
                .read()
                .contains(&(ws, session_id.clone()))
            {
                return Err(PortError::with_code(
                    ErrorCode::SessionArchived,
                    format!("Session '{}' is archived", session_id.0),
                ));
            }
            if let Ok(Some(dir)) = handle.inspect_workdir().await {
                if !dir.is_dir() {
                    return Err(PortError::with_code(
                        ErrorCode::WorkdirUnavailable,
                        format!(
                            "Session working directory is unavailable: {}",
                            dir.display()
                        ),
                    ));
                }
                return Ok(dir);
            }
        }
        if let Some(res) = loro_workdir::resolve_engine_terminal_cwd(
            &self.deps,
            self.project_catalog_data_dir.as_deref(),
            &candidates,
            session_id,
            |ws| {
                self.archived_sessions
                    .read()
                    .contains(&(ws.clone(), session_id.clone()))
            },
        )
        .await
        {
            return res;
        }
        Err(PortError::with_code(
            ErrorCode::SessionNotFound,
            format!("Session '{}' was not found", session_id.0),
        ))
    }

    pub(crate) async fn resolve_automation_session_workdir(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> Option<PathBuf> {
        if let Some(handle) = self.session_handle(workspace_id, session_id)
            && let Ok(Some(dir)) = handle.inspect_workdir().await
        {
            return Some(dir);
        }
        if let Ok(Some(meta)) = self.deps.engine.read_session_meta(workspace_id, session_id)
            && let Some(pid) = &meta.local_project_id
            && let Ok(Some(proj)) = project_ops::get_session_project(&self.deps, workspace_id, pid)
        {
            return Some(proj.root_path);
        }
        Some(self.deps.default_cwd.clone())
    }

    pub(crate) async fn build_automation_session_snapshot(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        now_ms: i64,
    ) -> Value {
        if let Some(handle) = self.session_handle(workspace_id, session_id)
            && let Ok((phase, live_out_of_turn)) = handle.inspect_status(now_ms.max(0) as u64).await
        {
            let (exec_state, phase_str) = match phase {
                SessionPhase::Idle { .. } if live_out_of_turn => ("busy", "running"),
                SessionPhase::Idle { .. } => ("idle", "idle"),
                SessionPhase::Preparing { .. } => ("busy", "initializing"),
                SessionPhase::Archived => ("idle", "archived"),
                SessionPhase::Running(ref r) => {
                    if r.pending_permissions.is_empty() {
                        ("busy", "running")
                    } else {
                        ("busy", "waiting_permission")
                    }
                }
                SessionPhase::Settling { .. } => ("busy", "settling"),
            };
            return json!({
                "sessionId": session_id.0,
                "workspaceId": workspace_id.0,
                "executionState": exec_state,
                "phase": phase_str,
                "now": now_ms,
            });
        }
        json!({
            "sessionId": session_id.0,
            "workspaceId": workspace_id.0,
            "executionState": "idle",
            "phase": "idle",
            "now": now_ms,
        })
    }

    pub async fn execute_async(
        &self,
        caller: &VerifiedPrincipal,
        cmd: AppCommand,
    ) -> PortResult<AppResponse> {
        let entitlement = match (&self.deps.backend, cmd.target_workspace()) {
            (Some(backend), Some(ws_id)) => match backend.entitlement() {
                Some(entitlement_port) => Some(entitlement_port.workspace_entitlement(ws_id)?),
                None => None,
            },
            _ => None,
        };
        enforce_command_policy(caller, &cmd, entitlement.as_ref())?;

        match cmd {
            AppCommand::ConfigureBackendProfile { profile } => Ok(AppResponse::ProfileConfigured {
                profile_id: profile.profile_id,
            }),
            AppCommand::ClearBackendProfile => Ok(AppResponse::ProfileCleared),
            AppCommand::RestoreMachineId {
                target_machine_id,
                active_host_pid,
            } => {
                let outcome = self
                    .deps
                    .identity
                    .restore_local_machine_id(&target_machine_id, active_host_pid)?;
                Ok(AppResponse::MachineIdRestored(outcome))
            }
            AppCommand::AttachWorkspace {
                workspace_id,
                security_mode,
            } => {
                let view = self.attach_workspace(&workspace_id, security_mode)?;
                Ok(AppResponse::WorkspaceAttached(view))
            }
            AppCommand::DetachWorkspace {
                workspace_id,
                erase_local_state,
            } => {
                let drained_sessions = self
                    .detach_workspace(&workspace_id, erase_local_state)
                    .await?;
                Ok(AppResponse::WorkspaceDetached {
                    workspace_id,
                    drained_sessions,
                })
            }
            AppCommand::RegisterProject { name, root_path } => {
                let (workspace_id, _) = self.resolve_project_workspace(None)?;
                self.register_workspace_project(&workspace_id, &name, &root_path)
            }
            AppCommand::RegisterWorkspaceProject {
                workspace_id,
                name,
                root_path,
            } => {
                let (workspace_id, _) = self.resolve_project_workspace(Some(&workspace_id))?;
                self.register_workspace_project(&workspace_id, &name, &root_path)
            }
            AppCommand::DeleteProject {
                workspace_id,
                local_project_id,
            } => {
                let (workspace_id, _) = self.resolve_project_workspace(Some(&workspace_id))?;
                let rec =
                    project_ops::delete_project(&self.deps, &workspace_id, &local_project_id)?;
                self.notify_project_catalog_changed(&workspace_id);
                Ok(AppResponse::ProjectDeleted(rec))
            }
            AppCommand::CreateLocalDirectory { parent_path, name } => {
                let path = self.deps.worktree.create_directory(&parent_path, &name)?;
                Ok(AppResponse::LocalDirectoryCreated { path })
            }
            AppCommand::CheckoutProjectBranch {
                workspace_id,
                local_project_id,
                root_path,
                branch_name,
                ..
            } => {
                let resolved_root = self.resolve_project_root_for_query(
                    &workspace_id,
                    local_project_id.as_ref(),
                    root_path,
                )?;
                let out = self
                    .deps
                    .worktree
                    .checkout_branch(&resolved_root, &branch_name);
                Ok(AppResponse::ProjectBranchCheckedOut(out))
            }
            AppCommand::CreateSession {
                workspace_id,
                session_id,
                turn_id,
                local_project_id,
                base_branch,
                use_worktree,
                adapter_id,
                custom_acp,
                mcp_server_ids,
                prompt,
            } => {
                self.admit_turn_and_wake(
                    caller,
                    workspace_id,
                    session_id,
                    turn_id,
                    0,
                    local_project_id,
                    None,
                    base_branch,
                    use_worktree,
                    adapter_id,
                    custom_acp,
                    None,
                    mcp_server_ids,
                    prompt,
                )
                .await
            }
            AppCommand::SendChat {
                workspace_id,
                session_id,
                turn_id,
                custom_acp,
                mcp_server_ids,
                prompt,
            } => {
                let adapter_id = if custom_acp.is_some() {
                    "custom".to_string()
                } else {
                    "default".to_string()
                };
                self.admit_turn_and_wake(
                    caller,
                    workspace_id,
                    session_id,
                    turn_id,
                    0,
                    None,
                    None,
                    None,
                    false,
                    adapter_id,
                    custom_acp,
                    None,
                    mcp_server_ids,
                    prompt,
                )
                .await
            }
            AppCommand::SteerTurn {
                workspace_id,
                session_id,
                turn_id,
                prompt,
            } => {
                self.handle_steer_turn_command(caller, workspace_id, session_id, turn_id, prompt)
                    .await
            }
            AppCommand::CancelSession {
                workspace_id,
                session_id,
                turn_id,
                subagent_task_id,
                cancel_id,
                pause_inbox,
            } => {
                drop(self.resolve_session_dispatch_requester(caller).await?);
                let outcome = if let Some(handle) = self.session_handle(&workspace_id, &session_id)
                {
                    let out = handle
                        .cancel_targeted(
                            turn_id.as_ref().map(|t| t.0.as_str()),
                            subagent_task_id.as_deref(),
                            cancel_id.as_deref(),
                            pause_inbox,
                        )
                        .await?;
                    if out.paused_inbox && self.deps.engine.is_connected() {
                        self.deps
                            .engine
                            .set_message_queue_paused(&workspace_id, &session_id, true)
                            .log_warn_if_err("runtime.pause_mq_on_cancel");
                    }
                    out
                } else if let Some(runner) = &self.loro_runner {
                    runner
                        .cancel_session_targeted(
                            &workspace_id,
                            &session_id.0,
                            turn_id.as_ref().map(|t| t.0.as_str()),
                            subagent_task_id.as_deref(),
                            cancel_id.as_deref(),
                            pause_inbox,
                        )
                        .await?
                } else {
                    if subagent_task_id.is_some() {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "The parent turn is no longer active.",
                        ));
                    }
                    let paused_inbox = pause_inbox && turn_id.is_none();
                    if paused_inbox {
                        self.deps
                            .inbox
                            .set_inbox_paused(&workspace_id, &session_id, true)?;
                        if self.deps.engine.is_connected() {
                            self.deps
                                .engine
                                .set_message_queue_paused(&workspace_id, &session_id, true)
                                .log_warn_if_err("runtime.pause_mq_on_cancel");
                        }
                    }
                    loro_cancel::CancelOutcome {
                        applied: false,
                        paused_inbox,
                    }
                };
                let _outcome = outcome;
                Ok(AppResponse::SessionCancelled { session_id })
            }
            AppCommand::ReplyPermission {
                workspace_id,
                session_id,
                decision,
            } => {
                let request_id = decision.request_id.clone();
                if let Some(handle) = self.session_handle(&workspace_id, &session_id) {
                    handle.reply_permission(decision).await?;
                } else if let Some(runner) = &self.loro_runner {
                    runner
                        .reply_permission(&workspace_id, &session_id.0, &decision)
                        .await;
                }
                Ok(AppResponse::PermissionReplied {
                    session_id,
                    request_id,
                })
            }
            AppCommand::DelegateChildSession {
                workspace_id,
                parent_session_id,
                child_session_id,
                turn_id,
                operation_id,
                adapter_id,
                custom_acp,
                prompt,
            } => {
                let parent_handle = self
                    .session_handle(&workspace_id, &parent_session_id)
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::NotFound,
                            format!("parent session '{}' is not active", parent_session_id.0),
                        )
                    })?;

                let grant = match parent_handle
                    .admit_child_delegation(child_session_id.0.clone())
                    .await?
                {
                    Ok(g) => g,
                    Err(ChildRejectReason::MaxDepthExceeded) => {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "child session delegation exceeded MAX_CHILD_DELEGATION_DEPTH",
                        ));
                    }
                    Err(ChildRejectReason::CollaborationStopped) => {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "collaborationStopped barrier blocks child delegation",
                        ));
                    }
                    Err(ChildRejectReason::DuplicateChildId) => {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            format!("duplicate child session id '{}'", child_session_id.0),
                        ));
                    }
                };

                let effective_custom = custom_acp.or(grant.inherited_custom_acp);
                let resolved_op_id =
                    operation_id.unwrap_or_else(|| format!("op:{}", child_session_id.0));
                let target = ParentDelegationTarget {
                    parent_handle,
                    parent_session_id,
                    operation_id: resolved_op_id,
                    source_turn_id: grant.active_turn_id,
                };

                self.admit_turn_and_wake(
                    caller,
                    workspace_id,
                    child_session_id,
                    turn_id,
                    grant.child_depth,
                    None,
                    grant.inherited_project_root,
                    None,
                    false,
                    adapter_id,
                    effective_custom,
                    Some(target),
                    Vec::new(),
                    prompt,
                )
                .await
            }
            AppCommand::ArchiveSession {
                workspace_id,
                session_id,
            } => {
                self.deps.pty.close_session_terminals(&session_id);
                self.record_archive_tombstone(&workspace_id, &session_id);
                let removed = self
                    .workspaces
                    .write()
                    .remove_session(&workspace_id, &session_id);
                if let Some(handle) = removed {
                    handle.archive().await?;
                }
                if let Some(runner) = &self.loro_runner {
                    runner.archive_session(&workspace_id, &session_id.0).await;
                }
                Ok(AppResponse::SessionArchived { session_id })
            }
            AppCommand::ProposeSchedule {
                workspace_id,
                invoking_session_id,
                request_id,
                title,
                prompt_text,
                rule,
            } => {
                let author = self
                    .authorize_schedule_caller(caller, &workspace_id, Some(&invoking_session_id))
                    .await?;
                let valid_req = validate_schedule_identifier("requestId", &request_id)?;
                let valid_title = validate_schedule_title(&title)?;
                validate_schedule_prompt(&prompt_text)?;
                validate_schedule_rule(&rule)?;
                let out = self
                    .deps
                    .schedule_repo
                    .propose_schedule(&ScheduleProposalInput {
                        workspace_id,
                        invoking_session_id,
                        author,
                        request_id: valid_req,
                        title: valid_title,
                        prompt_text,
                        rule,
                    })?;
                Ok(AppResponse::ScheduleProposed(out))
            }
            AppCommand::ProposeScheduleEdit {
                workspace_id,
                invoking_session_id,
                schedule_id,
                request_id,
                patch,
            } => {
                let author = self
                    .authorize_schedule_caller(caller, &workspace_id, Some(&invoking_session_id))
                    .await?;
                let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
                let valid_req = validate_schedule_identifier("requestId", &request_id)?;
                let normalized_title = match &patch.title {
                    Some(t) => Some(validate_schedule_title(t)?),
                    None => None,
                };
                if let Some(p) = &patch.prompt_text {
                    validate_schedule_prompt(p)?;
                }
                if let Some(r) = &patch.rule {
                    validate_schedule_rule(r)?;
                }
                if normalized_title.is_none() && patch.prompt_text.is_none() && patch.rule.is_none()
                {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "propose_edit requires at least one of title, prompt, or rule",
                    ));
                }
                let normalized_patch = ScheduleEditPatch {
                    title: normalized_title,
                    prompt_text: patch.prompt_text,
                    rule: patch.rule,
                };
                let out = self.deps.schedule_repo.propose_schedule_edit(
                    &workspace_id,
                    &invoking_session_id,
                    &author,
                    &valid_sched,
                    &valid_req,
                    &normalized_patch,
                )?;
                Ok(AppResponse::ScheduleProposed(out))
            }
            AppCommand::PauseSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
                request_id,
            } => {
                let author = self
                    .authorize_schedule_caller(caller, &workspace_id, invoking_session_id.as_ref())
                    .await?;
                let valid_sched = validate_schedule_identifier("scheduleId", &schedule_id)?;
                let valid_req = validate_schedule_identifier("requestId", &request_id)?;
                let changed = self.deps.schedule_repo.pause_schedule(
                    &workspace_id,
                    invoking_session_id.as_ref(),
                    &author,
                    &valid_sched,
                    &valid_req,
                )?;
                Ok(AppResponse::SchedulePaused {
                    schedule_id: valid_sched,
                    changed,
                })
            }
            AppCommand::AutomationRegister {
                workspace_id,
                invoking_session_id,
                target_session_id,
                registration,
            } => {
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                let (principal_uid, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        true,
                    )
                    .await?;
                let session_id = sid_opt.expect("require_target enforced");
                if registration.expires_at.is_some_and(|exp| exp <= now_ms) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "AUTOMATION_ALREADY_EXPIRED",
                    ));
                }
                let prog_ctx = AutomationProgramContext {
                    session_id: session_id.clone(),
                    workspace_id: workspace_id.clone(),
                    now_ms,
                };
                let sandbox = Arc::clone(&self.deps.automation_sandbox);
                let prog_src = registration.program.clone();
                tokio::task::spawn_blocking(move || sandbox.validate_program(&prog_src, &prog_ctx))
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id: workspace_id.clone(),
                };
                let wait = self.deps.automation_store.register_wait(
                    &scope,
                    &session_id,
                    &principal_uid,
                    &registration,
                    now_ms,
                )?;
                let payload = self.public_wait_json(&scope, &wait)?;
                self.wake_workspace_supervisor(&workspace_id);
                Ok(AppResponse::AutomationResult { payload })
            }
            AppCommand::AutomationRun {
                workspace_id,
                invoking_session_id,
                target_session_id,
                run_spec,
            } => {
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                let (principal_uid, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        true,
                    )
                    .await?;
                let session_id = sid_opt.expect("require_target enforced");
                let root = self
                    .resolve_automation_session_workdir(&workspace_id, &session_id)
                    .await
                    .ok_or_else(|| {
                        PortError::new(
                            PortErrorKind::Unavailable,
                            "AUTOMATION_EXEC_WORKSPACE_UNAVAILABLE",
                        )
                    })?;
                drop(resolve_contained_workdir(&root, run_spec.cwd.as_deref())?);
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id: workspace_id.clone(),
                };
                let wait = self.deps.automation_store.register_run(
                    &scope,
                    &session_id,
                    &principal_uid,
                    &run_spec,
                    now_ms,
                )?;
                let payload = self.public_wait_json(&scope, &wait)?;
                self.wake_workspace_supervisor(&workspace_id);
                Ok(AppResponse::AutomationResult { payload })
            }
            AppCommand::AutomationConfigure {
                workspace_id,
                invoking_session_id,
                target_session_id,
                settings,
            } => {
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                let (principal_uid, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        true,
                    )
                    .await?;
                let session_id = sid_opt.expect("require_target enforced");
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id: workspace_id.clone(),
                };
                let payload = self.deps.automation_store.configure_session_settings(
                    &scope,
                    &session_id,
                    &principal_uid,
                    &settings,
                    now_ms,
                )?;
                self.wake_workspace_supervisor(&workspace_id);
                Ok(AppResponse::AutomationResult { payload })
            }
            AppCommand::AutomationCancel {
                workspace_id,
                invoking_session_id: _,
                item_id,
            } => {
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                let principal_uid = self.resolve_session_dispatch_requester(caller).await?;
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id: workspace_id.clone(),
                };
                if let Some(wait) = self.deps.automation_store.get_wait(&scope, &item_id)? {
                    if wait.owner_machine_id != self.deps.machine_id {
                        return Err(PortError::new(
                            PortErrorKind::NotFound,
                            "AUTOMATION_NOT_FOUND",
                        ));
                    }
                    self.verify_owned_automation_session(
                        &workspace_id,
                        &wait.session_id,
                        &principal_uid,
                    )
                    .await?;
                    drop(
                        self.deps
                            .automation_store
                            .cancel_item(&scope, &wait.id, now_ms)?,
                    );
                    if wait.run.is_some()
                        && let Some((_, runs, _, _)) =
                            self.managed_runs_for_workspace(&workspace_id)
                    {
                        runs.stop(&wait.id);
                    }
                    let updated = self
                        .deps
                        .automation_store
                        .get_wait(&scope, &wait.id)?
                        .unwrap_or(wait);
                    let payload = self.public_wait_json(&scope, &updated)?;
                    self.wake_workspace_supervisor(&workspace_id);
                    return Ok(AppResponse::AutomationResult { payload });
                }
                if let Some(receipt) = self.deps.automation_store.get_receipt(&scope, &item_id)? {
                    if let Some(ref sid) = receipt.session_id {
                        self.verify_owned_automation_session(&workspace_id, sid, &principal_uid)
                            .await?;
                    }
                    let payload = self
                        .deps
                        .automation_store
                        .cancel_item(&scope, &item_id, now_ms)?
                        .unwrap_or(Value::Null);
                    self.wake_workspace_supervisor(&workspace_id);
                    return Ok(AppResponse::AutomationResult { payload });
                }
                Err(PortError::new(
                    PortErrorKind::NotFound,
                    "AUTOMATION_NOT_FOUND",
                ))
            }
            AppCommand::TickWorkspaceSchedulers {
                workspace_id,
                now_ms,
            } => {
                let effective_now =
                    now_ms.unwrap_or_else(|| self.deps.clock.now_epoch_ms().as_i64());
                let sched_next =
                    tick_workspace_schedules(self, &workspace_id, effective_now).await?;
                let auto_resources = match self.managed_runs_for_workspace(&workspace_id) {
                    Some(res) => Some(res),
                    None if !self.workspaces.read().is_detaching(&workspace_id) => {
                        if let Ok(mode) = self.resolve_workspace_mode(&workspace_id)
                            && self.ensure_not_shutting_down().is_ok()
                        {
                            drop(self.workspaces.write().attach(
                                &workspace_id,
                                mode,
                                &self.root_cancel,
                            ));
                        }
                        self.managed_runs_for_workspace(&workspace_id)
                    }
                    None => None,
                };
                let auto_next = if let Some((spawner, runs, active_checks, wake)) = auto_resources {
                    let mut reconciled = false;
                    tick_workspace_automations(
                        self,
                        &workspace_id,
                        &spawner,
                        &runs,
                        &active_checks,
                        &wake,
                        &mut reconciled,
                        effective_now,
                    )
                    .await?
                } else {
                    None
                };
                let next_wake_ms = match (sched_next, auto_next) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (Some(a), None) => Some(a),
                    (None, Some(b)) => Some(b),
                    (None, None) => None,
                };
                Ok(AppResponse::SchedulersTicked { next_wake_ms })
            }
            AppCommand::TerminalOpen {
                session_id,
                cols,
                rows,
            } => {
                let cwd = self.resolve_terminal_cwd(&session_id).await?;
                let (shell_program, shell_args) = self.deps.shell_command.clone();
                let env = (self.deps.terminal_env_builder)(&session_id.0);
                let out = self.deps.pty.open_terminal(TerminalOpenSpec {
                    session_id,
                    cwd,
                    cols,
                    rows,
                    shell_program,
                    shell_args,
                    env,
                })?;
                Ok(AppResponse::TerminalOpened(out))
            }
            AppCommand::TerminalAttach {
                terminal_id,
                cols,
                rows,
            } => {
                let replay = self.deps.pty.attach_terminal(&terminal_id, cols, rows)?;
                Ok(AppResponse::TerminalAttached(replay))
            }
            AppCommand::TerminalInput { terminal_id, data } => {
                self.deps.pty.write_terminal_input(&terminal_id, &data)?;
                Ok(AppResponse::TerminalAck)
            }
            AppCommand::TerminalResize {
                terminal_id,
                cols,
                rows,
            } => {
                self.deps.pty.resize_terminal(&terminal_id, cols, rows)?;
                Ok(AppResponse::TerminalAck)
            }
            AppCommand::TerminalClose { terminal_id } => {
                self.deps.pty.close_terminal(&terminal_id)?;
                Ok(AppResponse::TerminalAck)
            }
            AppCommand::TerminalCloseSession { session_id } => {
                self.deps.pty.close_session_terminals(&session_id);
                Ok(AppResponse::TerminalAck)
            }
            AppCommand::WithdrawQueuedInput {
                workspace_id,
                session_id,
                turn_id,
            } => {
                let withdrawn = self.deps.inbox.withdraw_pending_inbox_input(
                    &workspace_id,
                    &session_id,
                    &turn_id,
                )?;
                Ok(AppResponse::QueuedInputWithdrawn {
                    session_id,
                    turn_id,
                    withdrawn,
                })
            }
            AppCommand::ReportPreviewCandidate {
                workspace_id,
                mut candidate,
            } => {
                if candidate.host.trim().is_empty() || candidate.port == 0 {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "preview candidate requires valid host and port",
                    ));
                }
                if candidate.reported_at_ms <= 0 {
                    candidate.reported_at_ms = self.deps.clock.now_epoch_ms().as_i64();
                }
                self.preview_candidates.write().insert(
                    (workspace_id, candidate.session_id.clone()),
                    candidate.clone(),
                );
                Ok(AppResponse::PreviewCandidateReported(candidate))
            }
        }
    }

    pub async fn query_async(
        &self,
        caller: &VerifiedPrincipal,
        query: AppQuery,
    ) -> PortResult<AppResponse> {
        enforce_query_policy(caller, &query)?;

        match query {
            AppQuery::GetSessionStatuses {
                workspace_id,
                session_ids,
            } => {
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                let mut statuses = Vec::with_capacity(session_ids.len());
                for sid in session_ids {
                    if let Some(handle) = self.session_handle(&workspace_id, &sid)
                        && let Ok((phase, live_out_of_turn)) = handle.inspect_status(now_ms).await
                    {
                        let (exec_state, phase_str, active_turn_id) = match phase {
                            SessionPhase::Idle { .. } if live_out_of_turn => {
                                ("busy", "running", None)
                            }
                            SessionPhase::Idle { .. } => ("idle", "idle", None),
                            SessionPhase::Preparing { invocation, .. } => {
                                ("busy", "initializing", Some(TurnId(invocation.turn_id)))
                            }
                            SessionPhase::Running(running) => {
                                let p = if running.pending_permissions.is_empty() {
                                    "running"
                                } else {
                                    "waiting_permission"
                                };
                                ("busy", p, Some(TurnId(running.invocation.turn_id)))
                            }
                            SessionPhase::Settling { invocation, .. } => {
                                ("busy", "settling", Some(TurnId(invocation.turn_id)))
                            }
                            SessionPhase::Archived => ("idle", "archived", None),
                        };
                        statuses.push(SessionRuntimeStatus {
                            session_id: sid,
                            execution_state: exec_state.to_string(),
                            phase: phase_str.to_string(),
                            active_turn_id,
                        });
                    } else {
                        statuses.push(SessionRuntimeStatus {
                            session_id: sid,
                            execution_state: "idle".to_string(),
                            phase: "idle".to_string(),
                            active_turn_id: None,
                        });
                    }
                }
                Ok(AppResponse::SessionStatuses { statuses })
            }
            AppQuery::ListSchedules {
                workspace_id,
                invoking_session_id,
                filter_query,
                limit,
                offset,
            } => {
                let _author = self
                    .authorize_schedule_caller(caller, &workspace_id, invoking_session_id.as_ref())
                    .await?;
                let schedules = self.deps.schedule_repo.list_schedules(
                    &workspace_id,
                    filter_query.as_deref(),
                    limit,
                    offset,
                )?;
                Ok(AppResponse::SchedulesListed { schedules })
            }
            AppQuery::GetSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
            } => {
                let _author = self
                    .authorize_schedule_caller(caller, &workspace_id, invoking_session_id.as_ref())
                    .await?;
                let valid_id = validate_schedule_identifier("scheduleId", &schedule_id)?;
                let schedule = self
                    .deps
                    .schedule_repo
                    .get_schedule(&workspace_id, &valid_id)?;
                Ok(AppResponse::ScheduleRead { schedule })
            }
            AppQuery::AutomationSettings {
                workspace_id,
                invoking_session_id,
                target_session_id,
            } => {
                let (_, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        true,
                    )
                    .await?;
                let session_id = sid_opt.expect("require_target enforced");
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id,
                };
                let payload = self
                    .deps
                    .automation_store
                    .read_session_settings(&scope, &session_id)?;
                Ok(AppResponse::AutomationResult { payload })
            }
            AppQuery::AutomationList {
                workspace_id,
                invoking_session_id,
                target_session_id,
            } => {
                let (principal_uid, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        false,
                    )
                    .await?;
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id,
                };
                let owner_filter = sid_opt.is_none().then_some(&principal_uid);
                let waits = self.deps.automation_store.list_waits(
                    &scope,
                    owner_filter,
                    sid_opt.as_ref(),
                )?;
                let mut items = Vec::with_capacity(waits.len());
                for w in &waits {
                    items.push(self.public_wait_json(&scope, w)?);
                }
                Ok(AppResponse::AutomationResult {
                    payload: Value::Array(items),
                })
            }
            AppQuery::AutomationShow {
                workspace_id,
                invoking_session_id: _,
                item_id,
            } => {
                let principal_uid = self.resolve_session_dispatch_requester(caller).await?;
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id: workspace_id.clone(),
                };
                let Some(wait) = self.deps.automation_store.get_wait(&scope, &item_id)? else {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "AUTOMATION_NOT_FOUND",
                    ));
                };
                if wait.owner_machine_id != self.deps.machine_id {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "AUTOMATION_NOT_FOUND",
                    ));
                }
                self.verify_owned_automation_session(
                    &workspace_id,
                    &wait.session_id,
                    &principal_uid,
                )
                .await?;
                let payload = self.public_wait_json(&scope, &wait)?;
                Ok(AppResponse::AutomationResult { payload })
            }
            AppQuery::AutomationActivities {
                workspace_id,
                invoking_session_id,
                target_session_id,
                limit,
                before,
            } => {
                let (principal_uid, sid_opt) = self
                    .authorize_automation_context(
                        caller,
                        &workspace_id,
                        invoking_session_id.as_ref(),
                        target_session_id.as_ref(),
                        false,
                    )
                    .await?;
                let scope = AutomationWorkspaceScope {
                    machine_id: self.deps.machine_id.clone(),
                    workspace_id,
                };
                let owner_filter = sid_opt.is_none().then_some(&principal_uid);
                let page = self.deps.automation_store.list_activities(
                    &scope,
                    owner_filter,
                    sid_opt.as_ref(),
                    limit,
                    before.as_ref(),
                )?;
                let payload = serde_json::to_value(&page)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                Ok(AppResponse::AutomationResult { payload })
            }
            AppQuery::ListWorktreeFiles {
                workspace_id,
                repo_key,
                session_id,
                max_files,
            } => {
                let wt_root = match self.session_handle(&workspace_id, &session_id) {
                    Some(h) => match h.inspect_workdir().await {
                        Ok(Some(dir)) => dir,
                        _ => self
                            .deps
                            .worktree
                            .resolve_session_worktree_path(&repo_key, &session_id)?,
                    },
                    None => self
                        .deps
                        .worktree
                        .resolve_session_worktree_path(&repo_key, &session_id)?,
                };
                let res = self.deps.worktree.list_project_files(&wt_root, max_files)?;
                Ok(AppResponse::ProjectFilesListed(res))
            }
            AppQuery::ReadWorktreeFile {
                workspace_id,
                repo_key,
                session_id,
                relative_path,
                max_bytes,
            } => {
                let wt_root_opt = match self.session_handle(&workspace_id, &session_id) {
                    Some(h) => match h.inspect_workdir().await {
                        Ok(Some(dir)) => Some(dir),
                        _ => self
                            .deps
                            .worktree
                            .resolve_session_worktree_path(&repo_key, &session_id)
                            .ok(),
                    },
                    None => self
                        .deps
                        .worktree
                        .resolve_session_worktree_path(&repo_key, &session_id)
                        .ok(),
                };
                let file = match wt_root_opt {
                    Some(wt_root) => self.deps.worktree.read_project_file(
                        &wt_root,
                        &relative_path,
                        max_bytes,
                        false,
                    )?,
                    None => None,
                };
                Ok(AppResponse::ProjectFileRead { file })
            }
            other => self.query_sync(caller, other),
        }
    }

    pub async fn shutdown(&self) {
        self.shutdown_with_budget(self.settling_timeout.max(self.cancel_drain_timeout))
            .await;
    }

    pub async fn shutdown_with_budget(&self, budget: Duration) {
        self.root_cancel.cancel();
        *self.store_mirror_sub.lock() = None;
        self.e2ee_gateway.stop_machine_sharing();
        if let Some(runner) = &self.loro_runner {
            drop(tokio::time::timeout(budget, runner.shutdown()).await);
        }
        self.deps.pty.close_all_terminals();
        let (drained, in_flight) = self.workspaces.write().drain_all();
        shutdown_drained_workspaces(&self.deps, drained, in_flight, budget).await;
        let root_scope = self.root_scope.lock().take();
        if let Some(scope) = root_scope {
            scope.shutdown(budget).await;
        }
    }

    /// Returns the number of currently active agent turns across SQLite actors and Loro runners.
    pub async fn active_agent_turns(&self) -> u32 {
        let mut active_sessions = std::collections::BTreeSet::new();
        if let Some(runner) = &self.loro_runner {
            active_sessions.extend(runner.active_session_ids());
        }
        let handles = self.workspaces.read().all_sessions();
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        for (sid, handle) in handles {
            if let Ok((phase, live_out_of_turn)) = handle.inspect_status(now_ms).await
                && (!matches!(phase, SessionPhase::Idle { .. }) || live_out_of_turn)
            {
                active_sessions.insert(sid.0);
            }
        }
        u32::try_from(active_sessions.len()).unwrap_or(u32::MAX)
    }

    fn query_sync(&self, caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
        enforce_query_policy(caller, &query)?;

        match query {
            AppQuery::DaemonStatus => {
                let (active_profile_id, server_origin) = match &self.deps.backend {
                    Some(backend) => (
                        backend.profile().profile_id.clone(),
                        Some(backend.profile().server_origin.clone()),
                    ),
                    None => (ProfileId::local_default(), None),
                };
                let lease_mode = self
                    .deps
                    .storage_lease
                    .as_ref()
                    .map_or(self.deps.storage_lease_mode, |l| l.mode());
                Ok(AppResponse::DaemonStatus(DaemonStatusView {
                    machine_id: self.deps.machine_id.clone(),
                    connected: self.is_connected_composition(),
                    active_profile_id,
                    server_origin,
                    storage_lease_mode: lease_mode,
                    capabilities: self.capabilities(),
                }))
            }
            AppQuery::MachineIdentity => Ok(AppResponse::MachineIdentity {
                machine_id: self.deps.machine_id.clone(),
            }),
            AppQuery::ListAttachedWorkspaces => {
                let workspaces = self.workspaces.read().list_views();
                Ok(AppResponse::AttachedWorkspacesListed { workspaces })
            }
            AppQuery::ListProjects => {
                let workspace_id = match caller {
                    VerifiedPrincipal::AgentSession { workspace_id, .. } => workspace_id.clone(),
                    _ => self.resolve_project_workspace(None)?.0,
                };
                let projects =
                    project_ops::with_project_store(&self.deps, &workspace_id, |store| {
                        store.list_projects()
                    })?;
                Ok(AppResponse::ProjectsListed { projects })
            }
            AppQuery::ResolveProjectWorkspace { requested } => {
                let (workspace_id, name) = self.resolve_project_workspace(requested.as_ref())?;
                Ok(AppResponse::ProjectWorkspaceResolved { workspace_id, name })
            }
            AppQuery::ListProjectCatalog { requested } => {
                let attached = self.workspaces.read().list_views();
                let workspaces = project_ops::list_project_catalog(
                    &self.deps,
                    self.project_catalog_data_dir.as_deref(),
                    attached,
                    requested.as_ref(),
                )?;
                Ok(AppResponse::ProjectCatalogListed { workspaces })
            }
            AppQuery::ListWorkspaceProjects { workspace_id } => {
                let (workspace_id, _) = self.resolve_project_workspace(Some(&workspace_id))?;
                let projects =
                    project_ops::with_project_store(&self.deps, &workspace_id, |store| {
                        store.list_projects()
                    })?;
                Ok(AppResponse::ProjectsListed { projects })
            }
            AppQuery::PrepareProjectAdd { root_path, inspect } => {
                let prepared = project_ops::prepare_project_add(&self.deps, &root_path, inspect)?;
                Ok(AppResponse::ProjectAddPrepared(prepared))
            }
            AppQuery::PreflightProjectRemoval {
                workspace_id,
                local_project_id,
            } => {
                let preflight = project_ops::preflight_project_removal(
                    &self.deps,
                    &workspace_id,
                    &local_project_id,
                )?;
                Ok(AppResponse::ProjectRemovalPreflight(preflight))
            }
            AppQuery::ListBrowseRoots { home_dir } => {
                let info = self.deps.worktree.list_browse_roots(&home_dir)?;
                Ok(AppResponse::BrowseRootsListed(info))
            }
            AppQuery::BrowseLocalDirectory {
                home_dir,
                browse_query: mut query,
            } => {
                if query.registered_projects.is_empty()
                    && let Ok(projects) = self.deps.projects.list_projects()
                {
                    for p in projects {
                        query
                            .registered_projects
                            .insert(p.project_id.0, p.root_path);
                    }
                }
                let page = self.deps.worktree.browse_directory(&home_dir, &query)?;
                Ok(AppResponse::LocalDirectoryBrowsed(page))
            }
            AppQuery::InspectProjectGitSummary {
                workspace_id,
                local_project_id,
                root_path,
                ..
            } => {
                let resolved_root = self.resolve_project_root_for_query(
                    &workspace_id,
                    local_project_id.as_ref(),
                    root_path,
                )?;
                let summary = self.deps.worktree.inspect_git_summary(&resolved_root);
                Ok(AppResponse::ProjectGitSummary(summary))
            }
            AppQuery::ListProjectBranches {
                workspace_id,
                local_project_id,
                root_path,
                branch_query,
                ..
            } => {
                let resolved_root = self.resolve_project_root_for_query(
                    &workspace_id,
                    local_project_id.as_ref(),
                    root_path,
                )?;
                let page = self
                    .deps
                    .worktree
                    .list_branches(&resolved_root, &branch_query)?;
                Ok(AppResponse::ProjectBranchesListed(page))
            }
            AppQuery::SearchProjectFiles {
                workspace_id,
                local_project_id,
                root_path,
                search_query,
                limit,
                ..
            } => {
                let resolved_root = self.resolve_project_root_for_query(
                    &workspace_id,
                    local_project_id.as_ref(),
                    root_path,
                )?;
                let res = self.deps.worktree.search_project_files(
                    &resolved_root,
                    &search_query,
                    limit,
                )?;
                Ok(AppResponse::ProjectFilesSearched(res))
            }
            AppQuery::ListProjectFiles {
                workspace_id,
                local_project_id,
                root_path,
                max_files,
                ..
            } => {
                let resolved_root = self.resolve_project_root_for_query(
                    &workspace_id,
                    local_project_id.as_ref(),
                    root_path,
                )?;
                let res = self
                    .deps
                    .worktree
                    .list_project_files(&resolved_root, max_files)?;
                Ok(AppResponse::ProjectFilesListed(res))
            }
            AppQuery::ListProjectDirectory {
                workspace_id,
                local_project_id,
                root_path,
                relative_path,
                limit,
                ..
            } => {
                let resolved_root = self.resolve_project_root_for_query(
                    &workspace_id,
                    local_project_id.as_ref(),
                    root_path,
                )?;
                let page = self.deps.worktree.list_project_directory(
                    &resolved_root,
                    &relative_path,
                    limit,
                )?;
                Ok(AppResponse::ProjectDirectoryListed(page))
            }
            AppQuery::ReadProjectFile {
                workspace_id,
                local_project_id,
                root_path,
                relative_path,
                max_bytes,
                ..
            } => {
                let resolved_root = self.resolve_project_root_for_query(
                    &workspace_id,
                    local_project_id.as_ref(),
                    root_path,
                )?;
                let file = self.deps.worktree.read_project_file(
                    &resolved_root,
                    &relative_path,
                    max_bytes,
                    true,
                )?;
                Ok(AppResponse::ProjectFileRead { file })
            }
            AppQuery::ListProjectSkills {
                workspace_id,
                local_project_id,
                root_path,
                skill_dirs,
                known_fingerprint,
                ..
            } => {
                let resolved_root = self.resolve_project_root_for_query(
                    &workspace_id,
                    local_project_id.as_ref(),
                    root_path,
                )?;
                let listing = self.deps.worktree.list_project_skills(
                    &resolved_root,
                    &skill_dirs,
                    known_fingerprint.as_deref(),
                )?;
                Ok(AppResponse::ProjectSkillsListed(listing))
            }
            AppQuery::ListGlobalSkills {
                home_dir,
                known_fingerprint,
            } => {
                let listing = self
                    .deps
                    .worktree
                    .list_global_skills(&home_dir, known_fingerprint.as_deref())?;
                Ok(AppResponse::ProjectSkillsListed(listing))
            }
            AppQuery::ListWorktreeFiles {
                repo_key,
                session_id,
                max_files,
                ..
            } => {
                let wt_root = self
                    .deps
                    .worktree
                    .resolve_session_worktree_path(&repo_key, &session_id)?;
                let res = self.deps.worktree.list_project_files(&wt_root, max_files)?;
                Ok(AppResponse::ProjectFilesListed(res))
            }
            AppQuery::ReadWorktreeFile {
                repo_key,
                session_id,
                relative_path,
                max_bytes,
                ..
            } => {
                let file = match self
                    .deps
                    .worktree
                    .resolve_session_worktree_path(&repo_key, &session_id)
                {
                    Ok(wt_root) => self.deps.worktree.read_project_file(
                        &wt_root,
                        &relative_path,
                        max_bytes,
                        false,
                    )?,
                    Err(_) => None,
                };
                Ok(AppResponse::ProjectFileRead { file })
            }
            AppQuery::ListSessions { workspace_id } => {
                let sessions = match self.deps.engine.list_session_metas(&workspace_id) {
                    Ok(list) => list,
                    Err(err) if err.kind == PortErrorKind::Unavailable => Vec::new(),
                    Err(err) => return Err(err),
                };
                Ok(AppResponse::SessionsListed { sessions })
            }
            AppQuery::GetSessionStatuses { session_ids, .. } => {
                let statuses = session_ids
                    .into_iter()
                    .map(|session_id| SessionRuntimeStatus {
                        session_id,
                        execution_state: "idle".to_string(),
                        phase: "idle".to_string(),
                        active_turn_id: None,
                    })
                    .collect();
                Ok(AppResponse::SessionStatuses { statuses })
            }
            AppQuery::GetSessionHistory {
                workspace_id,
                session_id,
            } => {
                let turns = if workspace_id.0.is_empty() || workspace_id.0 == "*" {
                    self.deps.history.read_turns_by_session_id(&session_id)?
                } else {
                    self.deps
                        .history
                        .read_session_turns(&workspace_id, &session_id)?
                };
                Ok(AppResponse::SessionHistory { turns })
            }
            AppQuery::GetTurnDiff {
                workspace_id,
                session_id,
                turn_id,
            } => {
                let diff = self.deps.diff_store.read_turn_diff(
                    &workspace_id,
                    &session_id,
                    &turn_id,
                    self.deps.clock.now_epoch_ms().as_i64(),
                )?;
                Ok(AppResponse::TurnDiff { diff })
            }
            AppQuery::ScanProjectFiles { root_path } => {
                let index = self.deps.worktree.scan_project_files(&root_path)?;
                Ok(AppResponse::ProjectFilesScanned { index })
            }
            AppQuery::ListSchedules {
                workspace_id,
                invoking_session_id,
                filter_query,
                limit,
                offset,
            } => {
                if invoking_session_id.is_some()
                    || matches!(caller, VerifiedPrincipal::AgentSession { .. })
                {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "session-bound schedule queries require async runtime execution",
                    ));
                }
                let _uid = caller.effective_user_id().ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unauthorized,
                        "Schedule commands require a verified user identity",
                    )
                })?;
                let schedules = self.deps.schedule_repo.list_schedules(
                    &workspace_id,
                    filter_query.as_deref(),
                    limit,
                    offset,
                )?;
                Ok(AppResponse::SchedulesListed { schedules })
            }
            AppQuery::GetSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
            } => {
                if invoking_session_id.is_some()
                    || matches!(caller, VerifiedPrincipal::AgentSession { .. })
                {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        "session-bound schedule queries require async runtime execution",
                    ));
                }
                let _uid = caller.effective_user_id().ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Unauthorized,
                        "Schedule commands require a verified user identity",
                    )
                })?;
                let valid_id = validate_schedule_identifier("scheduleId", &schedule_id)?;
                let schedule = self
                    .deps
                    .schedule_repo
                    .get_schedule(&workspace_id, &valid_id)?;
                Ok(AppResponse::ScheduleRead { schedule })
            }
            AppQuery::AutomationSettings { .. }
            | AppQuery::AutomationList { .. }
            | AppQuery::AutomationShow { .. }
            | AppQuery::AutomationActivities { .. } => Err(PortError::new(
                PortErrorKind::Internal,
                "automation queries require async runtime execution",
            )),
            AppQuery::ListTerminals { session_id } => {
                let terminals = self.deps.pty.list_session_terminals(&session_id);
                Ok(AppResponse::TerminalsListed {
                    session_id,
                    terminals,
                })
            }
            AppQuery::ListOperations {
                workspace_id,
                parent_session_id,
                limit,
            } => {
                let operations = self.deps.inbox.list_delegated_results(
                    &workspace_id,
                    parent_session_id.as_ref(),
                    limit,
                )?;
                Ok(AppResponse::OperationsListed { operations })
            }
            AppQuery::GetOperation {
                workspace_id,
                operation_id,
            } => {
                let operation = self
                    .deps
                    .inbox
                    .get_delegated_result_by_operation(&workspace_id, &operation_id)?;
                Ok(AppResponse::OperationRead { operation })
            }
            AppQuery::ListSessionQueue {
                workspace_id,
                session_id,
            } => {
                let items = self
                    .deps
                    .inbox
                    .list_pending_inbox_inputs(&workspace_id, &session_id)?;
                Ok(AppResponse::SessionQueueListed { session_id, items })
            }
            AppQuery::ListPreviewCandidates { workspace_id } => {
                let candidates = self
                    .preview_candidates
                    .read()
                    .iter()
                    .filter(|((ws, _), _)| ws == &workspace_id)
                    .map(|(_, rec)| rec.clone())
                    .collect();
                Ok(AppResponse::PreviewCandidatesListed { candidates })
            }
        }
    }
}

impl DaemonRuntime {
    fn resolve_agent_config(
        &self,
        workspace_id: &WorkspaceId,
        config_id: &str,
    ) -> PortResult<AgentConfigRecord> {
        let dp = self.data_plane.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "local data plane is not attached to runtime",
            )
        })?;
        let raw = dp
            .read_agent_config(workspace_id, &self.deps.machine_id.0, config_id)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    format!("agent config '{config_id}' not found on machine"),
                )
            })?;
        Ok(parse_agent_config_record(config_id, &raw))
    }

    fn run_acp_capability_refresh(
        &self,
        request: &AcpCapabilityRefreshRequest,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        let cfg = self.resolve_agent_config(&request.workspace_id, &request.config_id)?;
        let outcome = self.deps.artifacts.probe_acp_capabilities(
            &cfg,
            request.read_model_options,
            on_progress,
        )?;
        if let Some(dp) = &self.data_plane {
            if outcome.success {
                let entry = build_acp_capability_cache_entry(
                    &outcome,
                    self.deps.clock.now_epoch_ms().as_u64(),
                );
                dp.write_acp_capabilities(
                    &request.workspace_id,
                    &self.deps.machine_id.0,
                    &request.config_id,
                    &entry,
                )
                .log_warn_if_err("runtime.write_acp_capabilities");
                if !outcome.observed_model_config_options.is_empty() {
                    let per_model: BTreeMap<String, Value> = outcome
                        .observed_model_config_options
                        .iter()
                        .map(|(m, opts)| (m.clone(), json!(opts)))
                        .collect();
                    dp.write_acp_model_config_options(
                        &request.workspace_id,
                        &self.deps.machine_id.0,
                        &request.config_id,
                        &outcome.source_version,
                        &per_model,
                    )
                    .log_warn_if_err("runtime.write_acp_model_config_options");
                }
            } else if outcome.auth_required && !outcome.auth_methods.is_empty() {
                let methods = Value::Array(normalize_auth_methods_json(&outcome.auth_methods));
                dp.write_acp_auth_methods(
                    &request.workspace_id,
                    &self.deps.machine_id.0,
                    &request.config_id,
                    &methods,
                )
                .log_warn_if_err("runtime.write_acp_auth_methods");
            }
        }
        Ok(outcome)
    }
}

impl ApplicationService for DaemonRuntime {
    fn execute(&self, caller: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(self.execute_async(caller, cmd)))
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(self.execute_async(caller, cmd))
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "single-threaded tokio runtime cannot block_in_place",
                ))
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(self.execute_async(caller, cmd))
        } else {
            Err(PortError::new(
                PortErrorKind::Internal,
                "tokio runtime unavailable",
            ))
        }
    }

    fn query(&self, caller: &VerifiedPrincipal, query: AppQuery) -> PortResult<AppResponse> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(self.query_async(caller, query)))
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(self.query_async(caller, query))
            } else {
                self.query_sync(caller, query)
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(self.query_async(caller, query))
        } else {
            self.query_sync(caller, query)
        }
    }

    fn set_mcp_http_endpoint(&self, endpoint: McpHttpEndpointConfig) {
        *self.mcp_endpoint.write() = Some(endpoint);
    }

    fn register_terminal_sink(&self, sink_id: u64, sink: Arc<dyn TerminalEventSink>) {
        self.deps.pty.register_sink(sink_id, sink);
    }

    fn unregister_terminal_sink(&self, sink_id: u64) {
        self.deps.pty.unregister_sink(sink_id);
    }

    fn drain_for_shutdown(&self) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(self.shutdown()));
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(self.shutdown());
            } else {
                lody_telemetry::tracing::warn!(
                    "single-threaded tokio runtime skipped sync drain_for_shutdown"
                );
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(self.shutdown());
        }
    }

    fn acp_binary_status(
        &self,
        caller: &VerifiedPrincipal,
        agent_type: &str,
    ) -> PortResult<lody_ports::AcpBinaryStatus> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot query host ACP binaries",
            ));
        }
        self.deps.artifacts.acp_binary_status(agent_type)
    }

    fn install_acp_binary(
        &self,
        caller: &VerifiedPrincipal,
        agent_type: &str,
        on_progress: &(dyn Fn(lody_ports::AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<lody_ports::AcpBinaryInstallOutcome> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot install host ACP binaries",
            ));
        }
        self.deps
            .artifacts
            .acp_binary_install(agent_type, on_progress)
    }

    fn refresh_acp_capabilities(
        &self,
        caller: &VerifiedPrincipal,
        request: &AcpCapabilityRefreshRequest,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot refresh host ACP capabilities",
            ));
        }
        self.run_acp_capability_refresh(request, on_progress)
    }

    fn authenticate_acp(
        &self,
        caller: &VerifiedPrincipal,
        request: &AcpAuthenticateRequest,
        on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "agent session principal cannot authenticate host ACP providers",
            ));
        }
        let cfg = match &request.action {
            AcpAuthenticateAction::Start { config_id, .. } => {
                Some(self.resolve_agent_config(&request.workspace_id, config_id)?)
            }
            AcpAuthenticateAction::Cancel { .. }
            | AcpAuthenticateAction::SubmitCode { .. }
            | AcpAuthenticateAction::SubmitInput { .. } => None,
        };
        let mut outcome =
            self.deps
                .artifacts
                .authenticate_acp(cfg.as_ref(), request, on_progress)?;
        if outcome.disposition == "authenticated"
            && let AcpAuthenticateAction::Start { config_id, .. } = &request.action
        {
            let refresh_req = AcpCapabilityRefreshRequest {
                workspace_id: request.workspace_id.clone(),
                config_id: config_id.clone(),
                force: true,
                read_model_options: false,
            };
            let noop = |_prog: AcpBinaryProgress| {};
            let refreshed = self
                .run_acp_capability_refresh(&refresh_req, &noop)
                .map(|r| r.success)
                .unwrap_or(false);
            outcome.capabilities_refreshed = Some(refreshed);
        }
        Ok(outcome)
    }

    fn set_data_plane_push_sink(&self, sink: Arc<dyn lody_ports::DataPlanePushSink>) {
        *self.push_sink_slot.write() = Some(Arc::clone(&sink));
        self.roost_history.attach_push_sink(Arc::clone(&sink));
        if let Some(runner) = &self.loro_runner {
            runner.set_push_sink(sink);
        }
    }

    fn notify_data_plane_room_changed(
        &self,
        workspace_id: &WorkspaceId,
        room: &lody_ports::DataPlaneRoom,
    ) {
        if let Some(runner) = &self.loro_runner {
            runner.notify_room_changed(workspace_id, room);
        }
    }

    fn machine_monitor_sampler(&self) -> Option<Arc<dyn MachineMonitorSampler>> {
        Some(Arc::clone(&self.machine_monitor))
    }

    fn session_live_status(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        include_activity: bool,
    ) -> PortResult<SessionLiveStatus> {
        if let Some(runner) = &self.loro_runner {
            return Ok(runner.live_status(workspace_id, &session_id.0, include_activity));
        }
        Ok(SessionLiveStatus {
            state: "unknown".to_string(),
            observed_at_ms: self.deps.clock.now_epoch_ms().as_u64(),
            reason: None,
            activity: None,
        })
    }

    fn dispatch_session_turn(
        &self,
        _caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        turn: lody_ports::LoroPendingUserTurn,
    ) -> PortResult<String> {
        if let Some(runner) = &self.loro_runner {
            return runner.offer_rpc_turn(workspace_id, &session_id.0, turn);
        }
        Ok("not-owned".to_string())
    }

    fn session_history_rpc(&self) -> Option<Arc<dyn SessionHistoryRpcPort>> {
        if self.data_plane.is_some() {
            Some(Arc::clone(&self.roost_history) as Arc<dyn SessionHistoryRpcPort>)
        } else {
            None
        }
    }

    fn session_attachments(&self) -> Option<Arc<dyn SessionAttachmentPort>> {
        Some(Arc::clone(&self.attachments) as Arc<dyn SessionAttachmentPort>)
    }

    fn workspace_bundle(&self) -> Option<Arc<dyn WorkspaceBundlePort>> {
        if self.data_plane.is_some() {
            Some(Arc::clone(&self.workspace_bundle) as Arc<dyn WorkspaceBundlePort>)
        } else {
            None
        }
    }

    fn clock(&self) -> Arc<dyn ClockPort> {
        Arc::clone(&self.deps.clock)
    }

    fn ids(&self) -> Arc<dyn IdGeneratorPort> {
        Arc::clone(&self.deps.ids)
    }

    fn execute_remote_e2ee_rpc(
        &self,
        request: lody_app::RemoteE2eeRpcEnvelope,
    ) -> PortResult<Value> {
        if let Ok(handle) = tokio::runtime::Handle::try_current()
            && handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread
        {
            return tokio::task::block_in_place(|| {
                handle.block_on(self.execute_remote_e2ee_rpc_async(request))
            });
        }
        if let Some(rt) = &self.owned_tokio {
            return rt.block_on(self.execute_remote_e2ee_rpc_async(request));
        }
        Err(PortError::new(
            PortErrorKind::Internal,
            "tokio runtime unavailable for remote E2EE RPC",
        ))
    }
}
