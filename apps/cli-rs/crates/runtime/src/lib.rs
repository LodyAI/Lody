#![forbid(unsafe_code)]
#![deny(clippy::await_holding_lock)]

mod acp_helpers;
mod acp_resume_handover;
pub mod actor;
mod agent_switch_handover;
mod app_service;
mod attachments;
pub(crate) mod automation_dispatch;
pub mod automation_runner;
mod cloud_provider;
mod code_collab_rpc;
pub(crate) mod delivery_runner;
pub mod e2ee_gateway;
mod finalize_runner;
pub mod github_poller;
mod invocation_context;
mod kernel_action_exec;
pub mod lock;
mod loro_cancel;
mod loro_local_project_delete;
mod loro_prompt_blocks;
mod loro_prompt_references;
mod loro_runner_setup;
#[cfg(test)]
mod loro_runner_tests;
mod loro_session_lifecycle;
mod loro_session_runner;
mod loro_workdir;
mod machine_agent_config;
pub mod machine_monitor;
mod mcp_catalog;
mod mcp_catalog_helpers;
mod mcp_catalog_official_mcp;
mod mcp_cloud_wake;
mod mcp_mounts;
mod mcp_remote_dispatch;
mod mcp_session_orchestration;
mod mcp_session_read;
mod mcp_session_read_helpers;
mod mcp_tools_extra;
pub mod pr_poller_runner;
mod project_ops;
pub mod pty;
mod remote_read_sync;
pub mod remote_sync_runner;
mod roost_history;
mod runtime_workdir;
mod schedule_commands;
pub mod schedule_runner;
mod session_chat_data_plane;
mod session_fork;
mod session_goal;
mod session_history_sink;
pub mod sorbet_bridge;
mod startup_supervisors;
pub mod system_effects;
pub mod task_scope;
mod text;
mod title_generator;
pub mod tonbo_hold;
mod ts_schedule_cloud_wake;
mod ts_schedule_e2ee_auth;
mod ts_schedule_params;
mod ts_schedule_runner;
mod ts_schedule_sync_gate;
mod ts_schedule_targets;
mod turn_diff_stats;
mod turn_execution_content;
mod web_preview;
pub mod workspace;
mod workspace_bundle;

pub use e2ee_gateway::{
    AuthorizedRemoteE2eeRequest, ContinuationProvenancePort, E2eeLedgerDeviceRecord,
    E2eeRemoteRpcGateway, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
    InMemoryE2eeWorkspaceTrust, MemberDerivationQuota, MemberDerivationQuotaStorePort,
    RealtimeJournal, RealtimeJournalStorePort, UnavailableE2eeWorkspaceTrust,
};
pub use github_poller::HttpGithubPollerClient;
pub use pty::PortablePtyManager;
pub use sorbet_bridge::{
    DaemonStoreMirrorSink, SORBET_MIRROR_STAMP_RENEWAL_MS, assert_json_has_no_secret_fields,
    assert_sorbet_mirror_has_no_secrets, sorbet_rpc_secret_context,
};
pub use system_effects::{SystemClock, SystemIdGenerator};
pub use tonbo_hold::{TONBO_HOLD_PATH, TonboHoldManager, TonboHoldOptions, TonboWorkGuard};

use acp_helpers::{
    build_acp_capability_cache_entry, normalize_auth_methods_json, parse_agent_config_record,
};

pub use actor::{ControlCommand, SessionHandle, SessionSpawnOptions, spawn_session_actor};
use automation_runner::{
    ManagedRunRegistry, resolve_contained_workdir, tick_workspace_automations,
};
use lody_app::{
    AppCommand, AppQuery, AppResponse, AttachedWorkspaceView, CapabilitySet, CustomCommandSpec,
    DaemonStatusView, ErrorCode, HistoryTurnRecord, LocalE2eeControlPort, LocalProjectId,
    MachineId, McpHttpEndpointConfig, PortError, PortErrorKind, PortResult, ProfileId,
    ScheduleEditPatch, SessionId, SessionRuntimeStatus, StorageLeaseMode, TurnId, UserId,
    VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode, enforce_query_policy,
};
use lody_kernel::SessionPhase;
use lody_ports::{
    AcpBinaryProgress, AcpCapabilityRefreshOutcome, AcpCapabilityRefreshRequest, AcpLauncherPort,
    AdmittedTurnInput, AgentConfigRecord, ArtifactRegistryPort, AutomationProgramContext,
    AutomationSandboxPort, AutomationStorePort, AutomationWorkspaceScope, BackendPort, ClockPort,
    DataPlaneSyncPort, DiffStorePort, EnginePort, GithubPollerClientPort, HistoryPort,
    IdGeneratorPort, InboxCategory, InboxStorePort, MachineIdentityPort, MachineMonitorSampler,
    McpServerMount, PrPollerStorePort, PreviewCandidateRecord, ProjectStorePort, PtyPort,
    ScheduleLedgerPort, ScheduleRepoPort, StorageLeasePort, TerminalOpenSpec, WorktreePort,
    validate_schedule_identifier, validate_schedule_prompt, validate_schedule_title,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::RwLock;
pub use pr_poller_runner::{
    PrPollPassSummary, PrPollTargetSpec, collect_workspace_pr_poll_targets, poll_github_targets,
};
pub use remote_sync_runner::{
    DEFAULT_CLOUD_REMOTE_ID, RemoteSyncWakeReason, WorkspaceRemoteSyncState,
    tick_workspace_remote_sync, tick_workspace_remote_sync_at,
};
use schedule_runner::tick_workspace_schedules;
use serde_json::{Value, json};
use session_chat_data_plane::SessionStorageKind;
pub use session_history_sink::UnsavedTurnSummary;
use std::collections::BTreeMap;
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

fn permission_timeout_from_env() -> Duration {
    lody_env::RuntimeTestEnv::from_process()
        .permission_timeout_ms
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
    // Keep last so SQLite handles and `LoroEngineHub` (`loro/files.lock`) drop before releasing `storage.lock`.
    pub storage_lease: Option<Arc<dyn StorageLeasePort>>,
}

type AmbientGhTokenCache = Arc<parking_lot::Mutex<Option<(u64, Option<String>)>>>;
type FallbackDispatchLockMap =
    Arc<parking_lot::Mutex<BTreeMap<WorkspaceId, Arc<tokio::sync::Mutex<()>>>>>;

#[derive(Clone)]
pub struct DaemonRuntime {
    machine_monitor: Arc<dyn MachineMonitorSampler>,
    roost_history: Arc<roost_history::RoostHistoryService>,
    attachments: Arc<attachments::LocalSessionAttachmentStore>,
    project_catalog_data_dir: Option<PathBuf>,
    workspace_bundle: Arc<workspace_bundle::LocalWorkspaceBundleService>,
    data_plane: Option<Arc<dyn DataPlaneSyncPort>>,
    data_plane_slot: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    push_sink_slot: Arc<RwLock<Option<Arc<dyn lody_ports::DataPlanePushSink>>>>,
    remote_sync_handle: Arc<RwLock<Option<Arc<dyn lody_ports::RemoteSyncHandle>>>>,
    pub(crate) remote_retry_state: Arc<mcp_remote_dispatch::RemoteRetryCoordinator>,
    store_mirror_sink: Arc<DaemonStoreMirrorSink>,
    store_mirror_sub: Arc<parking_lot::Mutex<Option<lody_agent::StoreMirrorSubscription>>>,
    e2ee_gateway: Arc<E2eeRemoteRpcGateway>,
    local_e2ee_control: Arc<RwLock<Option<Arc<dyn LocalE2eeControlPort>>>>,
    loro_runner: Option<loro_session_runner::LoroSessionRunner>,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    pub(crate) mcp_op_locks: mcp_session_orchestration::McpOpLockMap,
    acp_start_semaphore: Arc<Semaphore>,
    root_scope: Arc<parking_lot::Mutex<Option<TaskScope>>>,
    root_cancel: CancellationToken,
    workspaces: Arc<RwLock<FleetWorkspaceTable>>,
    archived_sessions: loro_session_lifecycle::ArchiveTombstoneMap,
    preview_worker: Arc<web_preview::Supervisor>,
    preview_candidates: Arc<RwLock<BTreeMap<(WorkspaceId, SessionId), PreviewCandidateRecord>>>,
    auto_title_in_flight: Arc<parking_lot::Mutex<std::collections::BTreeSet<(String, String)>>>,
    fallback_dispatch_locks: FallbackDispatchLockMap,
    gh_token_cache: AmbientGhTokenCache,
    settling_timeout: Duration,
    permission_timeout: Duration,
    cancel_drain_timeout: Duration,
    launch_mode: String,
    schedules_disabled_override: Arc<std::sync::atomic::AtomicBool>,
    tonbo_hold: Arc<TonboHoldManager>,
    code_collab_v3_host_instance: String,
    code_collab_v3_diff_slots: Arc<Semaphore>,
    code_collab_v3_diff: Arc<parking_lot::Mutex<code_collab_rpc::DiffV3Registry>>,
    code_collab_v3_diff_detail: Arc<parking_lot::Mutex<code_collab_rpc::DiffDetailV3Registry>>,
    code_collab_v3_browse: Arc<code_collab_rpc::BrowseV3Registry>,
    code_collab_v3_files: Arc<code_collab_rpc::FilesV3Registry>,
    pub(crate) diff_stats: Arc<turn_diff_stats::DiffStatsCoordinator>,
    owned_tokio: Option<Arc<tokio::runtime::Runtime>>,
    // Keep last so runtime-held data-plane/runner handles drop before `deps.storage_lease`.
    pub(crate) deps: Arc<DaemonDependencies>,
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
        let tokio_handle = tokio::runtime::Handle::try_current()
            .ok()
            .or_else(|| owned_tokio.as_ref().map(|rt| rt.handle().clone()));
        let tonbo_hold = Arc::new(TonboHoldManager::from_env(
            Arc::clone(&deps.clock),
            tokio_handle,
        ));
        let root_scope = TaskScope::root("daemon_runtime");
        let root_cancel = root_scope.token().clone();
        let deps = Arc::new(deps);
        let workspaces = Arc::new(RwLock::new(FleetWorkspaceTable::default()));
        let data_plane_slot = Arc::new(RwLock::new(None));
        let push_sink_slot = Arc::new(RwLock::new(None));
        let diff_stats = Arc::new(turn_diff_stats::DiffStatsCoordinator::new(
            Arc::clone(&deps),
            Arc::clone(&data_plane_slot),
            Arc::clone(&push_sink_slot),
            None,
            root_cancel.child_token(),
        ));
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
            remote_sync_handle: Arc::new(RwLock::new(None)),
            remote_retry_state: Arc::new(mcp_remote_dispatch::RemoteRetryCoordinator::default()),
            store_mirror_sink,
            store_mirror_sub: Arc::new(parking_lot::Mutex::new(None)),
            e2ee_gateway,
            local_e2ee_control: Arc::new(RwLock::new(None)),
            loro_runner: None,
            mcp_endpoint: Arc::new(RwLock::new(None)),
            mcp_stdio_mount_builder: None,
            mcp_op_locks: Arc::new(parking_lot::Mutex::new(BTreeMap::new())),
            acp_start_semaphore: Arc::new(Semaphore::new(max_starts)),
            root_scope: Arc::new(parking_lot::Mutex::new(Some(root_scope))),
            root_cancel,
            workspaces,
            archived_sessions: Arc::new(RwLock::new(BTreeMap::new())),
            preview_worker: Arc::default(),
            preview_candidates: Arc::new(RwLock::new(BTreeMap::new())),
            auto_title_in_flight: Arc::new(parking_lot::Mutex::new(
                std::collections::BTreeSet::new(),
            )),
            fallback_dispatch_locks: Arc::new(parking_lot::Mutex::new(BTreeMap::new())),
            gh_token_cache: Arc::new(parking_lot::Mutex::new(None)),
            settling_timeout,
            permission_timeout: permission_timeout_from_env(),
            cancel_drain_timeout: Duration::from_millis(
                lody_kernel::DEFAULT_CANCEL_DRAIN_TIMEOUT_MS,
            )
            .min(settling_timeout.max(Duration::from_millis(50))),
            launch_mode: "unknown".to_string(),
            schedules_disabled_override: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            tonbo_hold,
            code_collab_v3_host_instance: uuid::Uuid::new_v4().simple().to_string(),
            code_collab_v3_diff_slots: Arc::new(Semaphore::new(8)),
            code_collab_v3_diff: Arc::default(),
            code_collab_v3_diff_detail: Arc::default(),
            code_collab_v3_browse: Arc::new(code_collab_rpc::BrowseV3Registry::default()),
            code_collab_v3_files: Arc::new(code_collab_rpc::FilesV3Registry::default()),
            diff_stats,
            owned_tokio,
        }
    }

    pub fn set_schedules_disabled(&self, disabled: bool) {
        self.schedules_disabled_override
            .store(disabled, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn tonbo_hold(&self) -> &Arc<TonboHoldManager> {
        &self.tonbo_hold
    }

    pub fn with_tonbo_hold(mut self, tonbo_hold: Arc<TonboHoldManager>) -> Self {
        if let Some(runner) = &mut self.loro_runner {
            runner.set_tonbo_hold(Arc::clone(&tonbo_hold));
        }
        self.tonbo_hold = tonbo_hold;
        self
    }

    pub fn store_mirror_sink(&self) -> &Arc<DaemonStoreMirrorSink> {
        &self.store_mirror_sink
    }

    pub fn e2ee_gateway(&self) -> Arc<E2eeRemoteRpcGateway> {
        Arc::clone(&self.e2ee_gateway)
    }

    pub fn set_local_e2ee_control(&self, handler: Arc<dyn LocalE2eeControlPort>) {
        *self.local_e2ee_control.write() = Some(handler);
    }

    pub fn with_local_e2ee_control(self, handler: Arc<dyn LocalE2eeControlPort>) -> Self {
        self.set_local_e2ee_control(handler);
        self
    }

    pub fn local_e2ee_control(&self) -> Option<Arc<dyn LocalE2eeControlPort>> {
        self.local_e2ee_control.read().as_ref().map(Arc::clone)
    }

    pub fn set_e2ee_remote_control_enabled(&self, enabled: bool) {
        self.e2ee_gateway.set_remote_control_enabled(enabled);
    }

    pub fn set_realtime_journal(&self, journal: Arc<RealtimeJournal>) {
        self.e2ee_gateway.set_realtime_journal(journal);
    }

    pub fn with_realtime_journal(self, journal: Arc<RealtimeJournal>) -> Self {
        self.set_realtime_journal(journal);
        self
    }

    pub fn realtime_journal(&self) -> Option<Arc<RealtimeJournal>> {
        self.e2ee_gateway.realtime_journal()
    }

    pub fn set_member_derivation_quota(&self, quota: Arc<MemberDerivationQuota>) {
        self.e2ee_gateway.set_member_derivation_quota(quota);
    }

    pub fn with_member_derivation_quota(self, quota: Arc<MemberDerivationQuota>) -> Self {
        self.set_member_derivation_quota(quota);
        self
    }

    pub fn member_derivation_quota(&self) -> Option<Arc<MemberDerivationQuota>> {
        self.e2ee_gateway.member_derivation_quota()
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

    pub(crate) fn ensure_workspace_supervisor(&self, workspace_id: &WorkspaceId) {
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
        // The supervisor's first Meta scan opens the workspace namespace.
        if matches!(mount.security_mode(), WorkspaceSecurityMode::Unknown)
            || mount.supervisor_is_alive()
        {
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

    /// Signals an explicit remote-sync reconnect for `workspace_id`, clearing any active
    /// failure backoff window and waking the workspace supervisor immediately.
    pub fn request_workspace_remote_reconnect(&self, workspace_id: &WorkspaceId) {
        let wake_opt = {
            let table = self.workspaces.read();
            let Some(mount) = table.get(workspace_id) else {
                return;
            };
            if let Some(sync) = mount.remote_sync_state() {
                sync.lock().request_reconnect();
            }
            mount.supervisor_wake().cloned()
        };
        if let Some(wake) = wake_opt {
            wake.notify_one();
        }
    }

    pub(crate) fn request_all_workspaces_remote_reconnect(&self) {
        let wakes = self.workspaces.read().request_all_remote_reconnects();
        for wake in wakes {
            wake.notify_one();
        }
    }

    pub(crate) fn automation_dispatch_lock_for(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Arc<tokio::sync::Mutex<()>> {
        if let Some(lock) = self
            .workspaces
            .read()
            .get(workspace_id)
            .and_then(|m| m.automation_dispatch_lock().cloned())
        {
            return lock;
        }
        let mut guard = self.fallback_dispatch_locks.lock();
        Arc::clone(
            guard
                .entry(workspace_id.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Serializes `SessionMeta.autoDelivery` and `DeliveryProgress` writes per workspace.
    /// Invariant (AB-BA): always release this lock before cancelling receipts or acquiring
    /// `automation_dispatch_lock`.
    pub(crate) fn delivery_status_lock_for(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Arc<tokio::sync::Mutex<()>> {
        if let Some(lock) = self
            .workspaces
            .read()
            .get(workspace_id)
            .and_then(|m| m.delivery_status_lock().cloned())
        {
            return lock;
        }
        Arc::new(tokio::sync::Mutex::new(()))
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
            .retain(|(ws, _), _| ws != workspace_id);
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

    async fn erase_local_workspace_stores_async(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        let rt = self.clone();
        let ws = workspace_id.clone();
        tokio::task::spawn_blocking(move || rt.erase_local_workspace_stores(&ws))
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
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
                    self.erase_local_workspace_stores_async(workspace_id)
                        .await?;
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
                    self.erase_local_workspace_stores_async(workspace_id).await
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
        local_project_id: Option<LocalProjectId>,
        explicit_project_root: Option<PathBuf>,
        explicit_base_branch: Option<String>,
        use_worktree: bool,
        custom_acp: Option<CustomCommandSpec>,
    ) -> PortResult<SessionHandle> {
        if let Some(existing) = self.session_handle(workspace_id, session_id)
            && !existing.is_closed()
        {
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
        drop(guard);
        if self.is_session_archived(workspace_id, session_id) {
            return Err(PortError::session_archived(&session_id.0));
        }
        let mut guard = self.workspaces.write();
        let mount = guard.get_mut(workspace_id).ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "workspace is currently detaching",
            )
        })?;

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
        let handle = actor::spawn_session_actor_with_mcp_trust(
            SessionSpawnOptions {
                workspace_id: workspace_id.clone(),
                session_id: session_id.clone(),
                workspace_encrypted,
                initial_inbox_paused,
                depth: 0,
                local_project_id,
                project_root,
                base_branch,
                use_worktree,
                custom_acp,
                settling_timeout: self.settling_timeout,
                permission_timeout: self.permission_timeout,
                cancel_drain_timeout: self.cancel_drain_timeout,
                supervisor_wake,
                tonbo_hold: Some(Arc::clone(&self.tonbo_hold)),
                data_dir: self.project_catalog_data_dir.clone(),
            },
            Arc::clone(&self.deps),
            &spawner,
            Arc::clone(&self.mcp_endpoint),
            self.mcp_stdio_mount_builder.clone(),
            Arc::clone(&self.acp_start_semaphore),
            self.data_plane.clone(),
            Some(self.mcp_workspace_trust()),
            Some(Arc::clone(&self.diff_stats)),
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
        local_project_id: Option<LocalProjectId>,
        explicit_project_root: Option<PathBuf>,
        explicit_base_branch: Option<String>,
        use_worktree: bool,
        adapter_id: String,
        custom_acp: Option<CustomCommandSpec>,
        mcp_server_ids: Vec<String>,
        prompt: String,
    ) -> PortResult<AppResponse> {
        if self.is_session_archived(&workspace_id, &session_id) {
            return Err(PortError::session_archived(&session_id.0));
        }
        if let Some(existing) = self.session_handle(&workspace_id, &session_id)
            && !existing.is_closed()
            && matches!(existing.inspect_phase().await, Ok(SessionPhase::Archived))
        {
            drop(
                self.workspaces
                    .write()
                    .remove_session(&workspace_id, &session_id),
            );
            existing.shutdown().await;
        }
        let requester = self.resolve_session_dispatch_requester(caller).await?;
        self.tonbo_hold.mark_activity("user-turn");
        let signed_intent_verified = matches!(
            caller,
            VerifiedPrincipal::LocalHost { .. }
                | VerifiedPrincipal::AgentSession { .. }
                | VerifiedPrincipal::EncryptedMember { .. }
        );
        let deps = Arc::clone(&self.deps);
        let ws_persist = workspace_id.clone();
        let sid_persist = session_id.clone();
        let tid_persist = turn_id.clone();
        let requester_persist = requester.clone();
        let custom_acp_persist = custom_acp.clone();
        let local_project_id_persist = local_project_id.clone();
        let explicit_base_branch_persist = explicit_base_branch.clone();
        tokio::task::spawn_blocking(move || -> PortResult<()> {
            deps.inbox.admit_turn(&AdmittedTurnInput {
                workspace_id: ws_persist.clone(),
                session_id: sid_persist.clone(),
                turn_id: tid_persist.clone(),
                category: InboxCategory::Human,
                verified_requester: requester_persist.clone(),
                prompt_text: prompt.clone(),
                adapter_id,
                custom_acp: custom_acp_persist,
                mcp_server_ids,
                signed_intent_verified,
                signature_hex: None,
            })?;

            match deps
                .history
                .is_user_turn_durable(&ws_persist, &sid_persist, &tid_persist)
            {
                Ok(false) => {
                    ignore_unwired(deps.history.upsert_turn_record(
                        &ws_persist,
                        &sid_persist,
                        &HistoryTurnRecord {
                            turn_id: tid_persist.clone(),
                            author_user_id: Some(requester_persist.clone()),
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

            if deps.engine.is_connected() {
                match deps.engine.read_session_meta(&ws_persist, &sid_persist) {
                    Ok(Some(mut meta)) => {
                        meta.queue_paused = false;
                        meta.latest_user_msg_id = Some(tid_persist);
                        if meta.local_project_id.is_none() {
                            meta.local_project_id = local_project_id_persist;
                        }
                        if meta.base_branch.is_none() {
                            meta.base_branch = explicit_base_branch_persist;
                        }
                        deps.engine
                            .upsert_session_meta(&meta)
                            .log_warn_if_err("runtime.upsert_session_meta");
                        let auto_scope = AutomationWorkspaceScope {
                            machine_id: deps.machine_id.clone(),
                            workspace_id: ws_persist.clone(),
                        };
                        deps.automation_store
                            .wake_session_blocked(
                                &auto_scope,
                                &sid_persist,
                                deps.clock.now_epoch_ms().as_i64(),
                            )
                            .log_warn_if_err("runtime.wake_session_blocked");
                    }
                    Ok(None) => {
                        let root_sid = sid_persist.clone();
                        deps.engine
                            .upsert_session_meta(&lody_ports::SessionMetaSnapshot {
                                workspace_id: ws_persist,
                                session_id: sid_persist,
                                root_session_id: root_sid,
                                owner_user_id: requester_persist,
                                owner_machine_id: deps.machine_id.clone(),
                                deleted: false,
                                local_project_id: local_project_id_persist,
                                base_branch: explicit_base_branch_persist,
                                title: None,
                                status: lody_ports::SessionRunStatus::Running,
                                queue_paused: false,
                                queued_count: 0,
                                agent_config_id: None,
                                agent_config_fingerprint: None,
                                latest_user_msg_id: Some(tid_persist),
                                last_handled_user_msg_id: None,
                                linked_pull_requests: Vec::new(),
                            })
                            .log_warn_if_err("runtime.upsert_initial_session_meta");
                    }
                    Err(_) => {}
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        let handle = self.ensure_session_actor(
            &workspace_id,
            &session_id,
            local_project_id,
            explicit_project_root,
            explicit_base_branch,
            use_worktree,
            custom_acp,
        )?;
        handle.wake_inbox().await?;
        self.wake_workspace_supervisor(&workspace_id);

        Ok(AppResponse::SessionAccepted {
            session_id,
            turn_id,
        })
    }

    pub async fn execute_async(
        &self,
        caller: &VerifiedPrincipal,
        cmd: AppCommand,
    ) -> PortResult<AppResponse> {
        let cmd = match cmd {
            AppCommand::ArchiveSession {
                workspace_id,
                session_id,
            } if !matches!(caller, VerifiedPrincipal::AgentSession { .. })
                && (workspace_id.0.trim().is_empty() || workspace_id.0 == "*") =>
            {
                let resolved_ws = self
                    .resolve_session_workspace_id_async(&session_id)
                    .await?
                    .ok_or_else(|| {
                        PortError::with_code(
                            ErrorCode::SessionNotFound,
                            format!("session '{}' not found", session_id.0),
                        )
                    })?;
                AppCommand::ArchiveSession {
                    workspace_id: resolved_ws,
                    session_id,
                }
            }
            other => other,
        };
        self.enforce_command_policy_for_workspace(caller, &cmd)?;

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
                    local_project_id,
                    None,
                    base_branch,
                    use_worktree,
                    adapter_id,
                    custom_acp,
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
                mode_id,
                model_id,
            } => match self.session_storage_kind(&workspace_id, &session_id) {
                SessionStorageKind::LocalDataPlane => {
                    self.admit_chat_turn_via_data_plane(
                        caller,
                        &workspace_id,
                        &session_id,
                        &turn_id,
                        &prompt,
                        mode_id,
                        model_id,
                        mcp_server_ids,
                    )
                    .await
                }
                SessionStorageKind::NonLocal => Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "session '{}' is not owned by this machine and cannot be executed locally",
                        session_id.0
                    ),
                )),
                SessionStorageKind::Legacy => {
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
                        None,
                        None,
                        None,
                        false,
                        adapter_id,
                        custom_acp,
                        mcp_server_ids,
                        prompt,
                    )
                    .await
                }
            },
            AppCommand::SteerTurn {
                workspace_id,
                session_id,
                turn_id,
                prompt,
            } => {
                self.handle_steer_turn_command(caller, workspace_id, session_id, turn_id, prompt)
                    .await
            }
            AppCommand::McpSessionCreate { req } => self.mcp_session_create(caller, req).await,
            AppCommand::McpSessionChat { req } => self.mcp_session_chat(caller, req).await,
            AppCommand::McpOperationCancel { req } => self.mcp_operation_cancel(caller, req).await,
            AppCommand::McpConfigureServer { req } => self.mcp_configure_server(caller, req).await,
            AppCommand::McpAgentRolePropose { req } => {
                self.mcp_agent_role_propose(caller, req).await
            }
            AppCommand::McpSessionManage { req } => self.mcp_session_manage(caller, req).await,
            AppCommand::CancelSession {
                workspace_id,
                session_id,
                turn_id,
                subagent_task_id,
                cancel_id,
                pause_inbox,
            } => {
                drop(self.resolve_session_dispatch_requester(caller).await?);
                let outcome = self
                    .execute_cancel_session_core(
                        &workspace_id,
                        &session_id,
                        turn_id.as_ref().map(|t| t.0.as_str()),
                        subagent_task_id.as_deref(),
                        cancel_id.as_deref(),
                        pause_inbox,
                    )
                    .await?;
                Ok(AppResponse::SessionCancelled {
                    session_id,
                    applied: outcome.applied,
                })
            }
            AppCommand::McpCancelSession {
                workspace_id,
                invoking_session_id,
                session_id,
                turn_id,
                subagent_task_id,
            } => {
                self.mcp_cancel_session(
                    caller,
                    workspace_id,
                    invoking_session_id,
                    session_id,
                    turn_id,
                    subagent_task_id,
                )
                .await
            }
            AppCommand::ReplyPermission {
                workspace_id,
                session_id,
                decision,
            } => {
                let request_id = decision.request_id.clone();
                self.tonbo_hold.mark_activity("permission-resolved");
                if let Some(handle) = self.session_handle(&workspace_id, &session_id) {
                    handle.reply_permission(decision).await?;
                } else if let Some(runner) = &self.loro_runner {
                    if !runner
                        .reply_permission(&workspace_id, &session_id.0, &decision)
                        .await
                    {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "permission request is no longer pending or could not be delivered",
                        ));
                    }
                } else {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "session not active",
                    ));
                }
                Ok(AppResponse::PermissionReplied {
                    session_id,
                    request_id,
                })
            }
            AppCommand::ArchiveSession {
                workspace_id,
                session_id,
            } => {
                self.archive_single_session(&workspace_id, &session_id)
                    .await?;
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
                let out = self
                    .handle_propose_schedule_with_options(
                        caller,
                        &workspace_id,
                        &invoking_session_id,
                        request_id,
                        title,
                        prompt_text,
                        rule,
                        None,
                        None,
                    )
                    .await?;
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
                    schedule_commands::validate_proposal_rule(r)?;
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
                let mut out = self.deps.schedule_repo.propose_schedule_edit(
                    &workspace_id,
                    &invoking_session_id,
                    &author,
                    &valid_sched,
                    &valid_req,
                    &normalized_patch,
                )?;
                self.publish_schedule_proposal(&workspace_id, &invoking_session_id, &mut out)?;
                Ok(AppResponse::ScheduleProposed(out))
            }
            AppCommand::PauseSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
                request_id,
            } => {
                self.handle_pause_schedule(
                    caller,
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                )
                .await
            }
            AppCommand::CreateSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
                request_id,
                draft,
            } => {
                self.handle_create_schedule(
                    caller,
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                    draft,
                )
                .await
            }
            AppCommand::EditSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
                request_id,
                draft,
            } => {
                self.handle_edit_schedule(
                    caller,
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                    draft,
                )
                .await
            }
            AppCommand::ResumeSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
                request_id,
            } => {
                self.handle_resume_schedule(
                    caller,
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                )
                .await
            }
            AppCommand::DeleteSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
            } => {
                self.handle_delete_schedule(caller, workspace_id, invoking_session_id, schedule_id)
                    .await
            }
            AppCommand::RunSchedule {
                workspace_id,
                invoking_session_id,
                schedule_id,
                request_id,
            } => {
                self.handle_run_schedule(
                    caller,
                    workspace_id,
                    invoking_session_id,
                    schedule_id,
                    request_id,
                )
                .await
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
                let rt = self.clone();
                let payload = tokio::task::spawn_blocking(move || -> PortResult<Value> {
                    let wait = rt.deps.automation_store.register_wait(
                        &scope,
                        &session_id,
                        &principal_uid,
                        &registration,
                        now_ms,
                    )?;
                    rt.public_wait_json(&scope, &wait)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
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
                let rt = self.clone();
                let payload = tokio::task::spawn_blocking(move || -> PortResult<Value> {
                    let wait = rt.deps.automation_store.register_run(
                        &scope,
                        &session_id,
                        &principal_uid,
                        &run_spec,
                        now_ms,
                    )?;
                    rt.public_wait_json(&scope, &wait)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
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
                let delivery_lock = self.delivery_status_lock_for(&workspace_id);
                let (payload, cancel_event_id) = {
                    let _status_guard = delivery_lock.lock().await;
                    let deps = Arc::clone(&self.deps);
                    let rt_clone = self.clone();
                    let scope_c = scope.clone();
                    let sid_c = session_id.clone();
                    let settings_c = settings.clone();
                    tokio::task::spawn_blocking(move || -> PortResult<(Value, Option<String>)> {
                        let previous = deps
                            .automation_store
                            .read_session_settings(&scope_c, &sid_c)
                            .unwrap_or(Value::Null);
                        let updated = deps.automation_store.configure_session_settings(
                            &scope_c,
                            &sid_c,
                            &principal_uid,
                            &settings_c,
                            now_ms,
                        )?;
                        let cancel_ev = crate::delivery_runner::apply_auto_deliver_configure_locked(
                            &rt_clone,
                            &scope_c,
                            &sid_c,
                            &previous,
                            &settings_c,
                            now_ms,
                        );
                        Ok((updated, cancel_ev))
                    })
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
                };
                // Release `delivery_status_lock` before cancelling receipts (AB-BA lock order).
                if let Some(event_id) = cancel_event_id {
                    let deps = Arc::clone(&self.deps);
                    let scope_c = scope.clone();
                    tokio::task::spawn_blocking(move || {
                        crate::delivery_runner::cancel_unsent_delivery_receipts(
                            deps.automation_store.as_ref(),
                            &scope_c,
                            &event_id,
                            now_ms,
                        );
                    })
                    .await
                    .log_warn_if_err("delivery.cancel_receipts_join");
                }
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
                enum CancelTarget {
                    Wait(Box<lody_ports::AutomationWaitRecord>),
                    Receipt(Box<lody_ports::AutomationReceiptRecord>),
                    Missing,
                }
                let deps = Arc::clone(&self.deps);
                let scope_lookup = scope.clone();
                let item_id_lookup = item_id.clone();
                let target = tokio::task::spawn_blocking(move || -> PortResult<CancelTarget> {
                    if let Some(wait) = deps
                        .automation_store
                        .get_wait(&scope_lookup, &item_id_lookup)?
                    {
                        return Ok(CancelTarget::Wait(Box::new(wait)));
                    }
                    if let Some(receipt) = deps
                        .automation_store
                        .get_receipt(&scope_lookup, &item_id_lookup)?
                    {
                        return Ok(CancelTarget::Receipt(Box::new(receipt)));
                    }
                    Ok(CancelTarget::Missing)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

                match target {
                    CancelTarget::Wait(wait) => {
                        let wait = *wait;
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
                        let has_run = wait.run.is_some();
                        let wait_id = wait.id.clone();
                        let inv_id = wait.invocation_id.clone();
                        let wait_sid = wait.session_id.clone();
                        let rt = self.clone();
                        let scope_c = scope.clone();
                        let payload = tokio::task::spawn_blocking(move || -> PortResult<Value> {
                            drop(
                                rt.deps
                                    .automation_store
                                    .cancel_item(&scope_c, &wait.id, now_ms)?,
                            );
                            let updated = rt
                                .deps
                                .automation_store
                                .get_wait(&scope_c, &wait.id)?
                                .unwrap_or(wait);
                            rt.public_wait_json(&scope_c, &updated)
                        })
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                        if has_run
                            && let Some((_, runs, _, _)) =
                                self.managed_runs_for_workspace(&workspace_id)
                        {
                            runs.stop_and_wait(&wait_id).await;
                        }
                        if let Some(rcpt_id) = inv_id {
                            let deps_r = Arc::clone(&self.deps);
                            let scope_r = scope.clone();
                            if let Ok(Some(rcpt)) = tokio::task::spawn_blocking(move || {
                                deps_r.automation_store.get_receipt(&scope_r, &rcpt_id)
                            })
                            .await
                            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
                                && rcpt.state == lody_ports::AutomationReceiptState::Cancelling
                            {
                                let target_sid = rcpt.session_id.clone().unwrap_or(wait_sid);
                                automation_dispatch::drive_cancelling_receipt(
                                    self,
                                    &scope,
                                    &rcpt,
                                    &target_sid,
                                    now_ms,
                                )
                                .await
                                .log_warn_if_err("automation.cancel_receipt_drive");
                            }
                        }
                        self.wake_workspace_supervisor(&workspace_id);
                        Ok(AppResponse::AutomationResult { payload })
                    }
                    CancelTarget::Receipt(receipt) => {
                        if let Some(ref sid) = receipt.session_id {
                            self.verify_owned_automation_session(
                                &workspace_id,
                                sid,
                                &principal_uid,
                            )
                            .await?;
                        }
                        let deps = Arc::clone(&self.deps);
                        let scope_c = scope.clone();
                        let item_id_c = item_id.clone();
                        let mut payload = tokio::task::spawn_blocking(move || {
                            Ok::<_, PortError>(
                                deps.automation_store
                                    .cancel_item(&scope_c, &item_id_c, now_ms)?
                                    .unwrap_or(Value::Null),
                            )
                        })
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                        if let Ok(updated_rcpt) = serde_json::from_value::<
                            lody_ports::AutomationReceiptRecord,
                        >(payload.clone())
                            && updated_rcpt.state == lody_ports::AutomationReceiptState::Cancelling
                        {
                            let target_sid = updated_rcpt
                                .session_id
                                .clone()
                                .or_else(|| receipt.session_id.clone());
                            if let Some(sid) = target_sid {
                                automation_dispatch::drive_cancelling_receipt(
                                    self,
                                    &scope,
                                    &updated_rcpt,
                                    &sid,
                                    now_ms,
                                )
                                .await
                                .log_warn_if_err("automation.cancel_receipt_drive");
                                let deps_r = Arc::clone(&self.deps);
                                let scope_r = scope.clone();
                                let rid = updated_rcpt.id.clone();
                                if let Ok(Some(fresh)) = tokio::task::spawn_blocking(move || {
                                    deps_r.automation_store.get_receipt(&scope_r, &rid)
                                })
                                .await
                                .map_err(|e| {
                                    PortError::new(PortErrorKind::Internal, e.to_string())
                                })? && let Ok(v) = serde_json::to_value(fresh)
                                {
                                    payload = v;
                                }
                            }
                        }
                        self.wake_workspace_supervisor(&workspace_id);
                        Ok(AppResponse::AutomationResult { payload })
                    }
                    CancelTarget::Missing => Err(PortError::new(
                        PortErrorKind::NotFound,
                        "AUTOMATION_NOT_FOUND",
                    )),
                }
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
                let deps = Arc::clone(&self.deps);
                let ws = workspace_id;
                let sid = session_id.clone();
                let tid = turn_id.clone();
                let withdrawn = tokio::task::spawn_blocking(move || {
                    deps.inbox.withdraw_pending_inbox_input(&ws, &sid, &tid)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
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
                if lody_app::ApplicationService::has_web_preview(self) {
                    let _hold = self.tonbo_hold.enter_work(format!(
                        "preview:candidate-report:{}",
                        self.deps.ids.next_uuid()
                    ));
                    self.tonbo_hold.mark_activity("web-preview-candidate");
                    self.report_preview_candidate(caller, &workspace_id, &mut candidate)?;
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
                    } else if let Some(runner) = &self.loro_runner {
                        let live = runner.live_status(&workspace_id, &sid.0, false);
                        let (exec_state, phase_str) = match live.state.as_str() {
                            "initializing" => ("busy", "initializing"),
                            "running" => ("busy", "running"),
                            "waiting" => ("busy", "waiting_permission"),
                            "settling" => ("busy", "settling"),
                            _ if runner.is_session_archived(&workspace_id, &sid.0) => {
                                ("idle", "archived")
                            }
                            _ => ("idle", "idle"),
                        };
                        statuses.push(SessionRuntimeStatus {
                            session_id: sid,
                            execution_state: exec_state.to_string(),
                            phase: phase_str.to_string(),
                            active_turn_id: None,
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
            AppQuery::McpListSessions {
                workspace_id,
                params,
            } => self.mcp_list_sessions(caller, workspace_id, params).await,
            AppQuery::McpGetSessionStatuses {
                workspace_id,
                session_ids,
            } => {
                self.mcp_get_session_statuses(caller, workspace_id, session_ids)
                    .await
            }
            AppQuery::McpGetSessionHistory {
                workspace_id,
                params,
            } => {
                self.mcp_get_session_history(caller, workspace_id, params)
                    .await
            }
            AppQuery::McpListSessionQueue {
                workspace_id,
                invoking_session_id,
                session_id,
            } => {
                self.mcp_list_session_queue(caller, workspace_id, invoking_session_id, session_id)
                    .await
            }
            AppQuery::McpCatalog {
                workspace_id,
                params,
            } => self.mcp_catalog(caller, workspace_id, params).await,
            AppQuery::McpOperationGet { req } => self.mcp_operation_get(caller, req).await,
            AppQuery::McpOperationList { req } => self.mcp_operation_list(caller, req).await,
            AppQuery::McpSessionCreateOptions { req } => {
                self.mcp_session_create_options(caller, req).await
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
                let result = self.deps.schedule_repo.list_schedule_page(
                    &workspace_id,
                    filter_query.as_deref(),
                    limit,
                    offset,
                )?;
                Ok(AppResponse::SchedulesListed { result })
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
                let deps = Arc::clone(&self.deps);
                let payload = tokio::task::spawn_blocking(move || {
                    deps.automation_store
                        .read_session_settings(&scope, &session_id)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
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
                let rt = self.clone();
                let items = tokio::task::spawn_blocking(move || -> PortResult<Vec<Value>> {
                    let owner_filter = sid_opt.is_none().then_some(&principal_uid);
                    let waits = rt.deps.automation_store.list_waits(
                        &scope,
                        owner_filter,
                        sid_opt.as_ref(),
                    )?;
                    let mut items = Vec::with_capacity(waits.len());
                    for w in &waits {
                        items.push(rt.public_wait_json(&scope, w)?);
                    }
                    Ok(items)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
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
                let deps = Arc::clone(&self.deps);
                let scope_lookup = scope.clone();
                let Some(wait) = tokio::task::spawn_blocking(move || {
                    deps.automation_store.get_wait(&scope_lookup, &item_id)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
                else {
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
                let rt = self.clone();
                let payload =
                    tokio::task::spawn_blocking(move || rt.public_wait_json(&scope, &wait))
                        .await
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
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
                let deps = Arc::clone(&self.deps);
                let page = tokio::task::spawn_blocking(move || {
                    let owner_filter = sid_opt.is_none().then_some(&principal_uid);
                    deps.automation_store.list_activities(
                        &scope,
                        owner_filter,
                        sid_opt.as_ref(),
                        limit,
                        before.as_ref(),
                    )
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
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
            other @ (AppQuery::DaemonStatus
            | AppQuery::MachineIdentity
            | AppQuery::ListAttachedWorkspaces
            | AppQuery::ListTerminals { .. }
            | AppQuery::ListPreviewCandidates { .. }) => self.query_sync(caller, other),
            other => {
                let rt = self.clone();
                let caller = caller.clone();
                tokio::task::spawn_blocking(move || rt.query_sync(&caller, other))
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
            }
        }
    }

    pub async fn shutdown(&self) {
        self.shutdown_with_budget(self.settling_timeout.max(self.cancel_drain_timeout))
            .await;
    }

    pub async fn shutdown_with_budget(&self, budget: Duration) {
        self.preview_worker.shutdown();
        self.root_cancel.cancel();
        self.release_all_delegated_operation_watches();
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
        self.tonbo_hold.stop_bounded(budget).await;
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
                let turns = if workspace_id.0.trim().is_empty() || workspace_id.0 == "*" {
                    if let Some(ws) = self.resolve_session_workspace_id_fast(&session_id)? {
                        let fast_turns = self.deps.history.read_session_turns(&ws, &session_id)?;
                        if !fast_turns.is_empty() {
                            fast_turns
                        } else {
                            self.deps.history.read_turns_by_session_id(&session_id)?
                        }
                    } else {
                        self.deps.history.read_turns_by_session_id(&session_id)?
                    }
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
                let now_ms = self.deps.clock.now_epoch_ms().as_i64();
                let diff = if workspace_id.0.trim().is_empty() || workspace_id.0 == "*" {
                    if let Some(resolved_ws) = self.resolve_session_workspace_id(&session_id)? {
                        self.deps.diff_store.read_turn_diff(
                            &resolved_ws,
                            &session_id,
                            &turn_id,
                            now_ms,
                        )?
                    } else {
                        self.deps.diff_store.read_turn_diff_by_session_id(
                            &session_id,
                            &turn_id,
                            now_ms,
                        )?
                    }
                } else {
                    self.deps.diff_store.read_turn_diff(
                        &workspace_id,
                        &session_id,
                        &turn_id,
                        now_ms,
                    )?
                };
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
                let result = self.deps.schedule_repo.list_schedule_page(
                    &workspace_id,
                    filter_query.as_deref(),
                    limit,
                    offset,
                )?;
                Ok(AppResponse::SchedulesListed { result })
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
            | AppQuery::AutomationActivities { .. }
            | AppQuery::McpListSessions { .. }
            | AppQuery::McpGetSessionStatuses { .. }
            | AppQuery::McpGetSessionHistory { .. }
            | AppQuery::McpListSessionQueue { .. }
            | AppQuery::McpCatalog { .. }
            | AppQuery::McpOperationGet { .. }
            | AppQuery::McpOperationList { .. }
            | AppQuery::McpSessionCreateOptions { .. } => Err(PortError::new(
                PortErrorKind::Internal,
                "async query requires async runtime execution",
            )),
            AppQuery::ListTerminals { session_id } => {
                let terminals = self.deps.pty.list_session_terminals(&session_id);
                Ok(AppResponse::TerminalsListed {
                    session_id,
                    terminals,
                })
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
        self.probe_config(request, on_progress, cfg, None)
    }
    pub(crate) fn block_on_sync<T>(
        &self,
        unavailable_msg: &str,
        fut: impl std::future::Future<Output = PortResult<T>>,
    ) -> PortResult<T> {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| handle.block_on(fut))
            } else if let Some(rt) = &self.owned_tokio {
                rt.block_on(fut)
            } else {
                Err(PortError::new(
                    PortErrorKind::Internal,
                    "single-threaded tokio runtime cannot block_in_place",
                ))
            }
        } else if let Some(rt) = &self.owned_tokio {
            rt.block_on(fut)
        } else {
            Err(PortError::new(PortErrorKind::Internal, unavailable_msg))
        }
    }
}
