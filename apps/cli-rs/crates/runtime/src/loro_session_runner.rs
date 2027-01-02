use crate::acp_resume_handover::{
    DEFAULT_HISTORY_SYNC_TIMEOUT, PrepareAgentSpawnArgs, ResumeHandoverPlan,
    commit_resume_handover_notice, run_cancellable_prepare_agent_spawn,
};
use crate::actor::extract_auto_resolve_at_ms;
use crate::agent_switch_handover::{
    AgentSwitchHandoverPlan, commit_agent_switch_notice, prepare_agent_switch_handover,
};
use crate::finalize_runner::{
    FinalizationHooks, FinalizationRunnerInput, FinalizationStageBudgets,
    run_finalization_pipeline, trace_kernel_step,
};
use crate::kernel_action_exec::{
    DispatchPromptOutcome, DrainActiveGuard, IdlePumpHandle, InFlightTurnGuard, LoroActionStep,
    LoroPendingExit, LoroTurnLoopExit, RunningAcpEventStep, SessionSlot, TaggedAcpEvent,
    build_live_status_from_slot, cancel_pending_permissions_for_settling, compute_pending_exit,
    dispatch_loro_prompt_to_port, dp_lookup_owned_session_meta, dp_read_pending_turns,
    drain_loro_acp_turn, execute_or_classify_loro_action, is_turn_scoped_acp_event,
    translate_running_acp_event,
};
use crate::loro_cancel::{
    CancelOutcome, PostCancelArgs, SeenCancelMarkerMap, SlotCancelCtx, SlotCancelPrecheck,
    apply_slot_post_cancel, execute_subagent_cancel, find_active_subagent_port,
    is_cancel_marker_seen, normalize_cancel_id_marker, persist_pause_inbox_and_mq,
    precheck_slot_cancel, wait_cancel_waiters,
};
use crate::loro_local_project_delete::LocalProjectDeleteCoordinator;
use crate::loro_session_lifecycle::{
    ArchiveTombstoneMap, DrainSupervisorWakeGuard, SessionSlotMap, SupervisorWakeCallback,
    WorkspaceMetaLifecycleState, dp_read_session_meta_entry, evict_archived_idle_slot,
    evict_slot_and_take_rescan, evict_slot_if_same, evict_unstarted_idle_slot,
    execute_background_or_config_loro_action, execute_running_loro_action,
    promote_first_queued_loro,
};
use crate::loro_workdir::prepare_loro_turn_start;
use crate::mcp_mounts::{
    HttpRelayPreparer, McpWorkspaceTrust, external_mcp_digest,
    resolve_external_mcp_for_turn_with_leases,
};
use crate::session_history_sink::{
    DiffCaptureScopeFallback, DrainAllPermMeta as _, LoroHistorySink, PendingPermMeta,
    PermissionOwner, PermissionPromptInput, RoostMutatedCallback, SessionHistorySink,
    active_turn_id, cancel_pending_permission_sink, flush_text_thought_buffers,
    is_switching_agent_config, publish_running_presence_for_slot,
    reconcile_loro_session_startup_processing, settle_gen_or,
};
use crate::{DaemonDependencies, McpStdioMountBuilder};
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{
    FinalizationContext, FrozenTurnInvocation, Generation, KernelAction, KernelEvent,
    PresencePublishReason, SessionPhase, TurnOutcome, TurnSourceKind, TurnTerminalReason,
    WarmAgentHandle, step,
};
use lody_ports::{
    AcpSessionPort, AgentConfigRecord, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    LoroMetaSessionInfo, LoroPendingUserTurn, McpServerMount, PortResult, SessionAttachmentPort,
    SessionId, SessionLiveStatus, WorkspaceId, WorkspaceSecurityMode,
};
use lody_telemetry::{
    ParityTraceEvent, ResultObserveExt as _, emit_parity_event, session_turn_span,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{Notify, mpsc};
use tokio_util::sync::CancellationToken;

const STREAM_FLUSH_INTERVAL: Duration = Duration::from_millis(45);
// Match the TS daemon's bound on holding history writes for the user's message.
const DEFAULT_OFFERED_MESSAGE_WAIT: Duration = Duration::from_secs(60);
mod accessors;
mod cancel;
mod github_cred;
mod input_queue;
mod interactions;
mod pending_evidence;
mod room_sync;
pub(crate) use room_sync::StopInstanceOutcome;
mod roost_steer;
mod rpc_turns;
mod settlement;
pub(crate) mod steer_config;

pub(crate) use accessors::resident_agents;
use pending_evidence::{PendingEvidenceBackoffState, TurnExecOutcome};
pub(crate) use rpc_turns::OfferAuthority;
use rpc_turns::{PreStartCanceledMap, RpcPendingTurnMap, TerminalTurnMap};
pub(crate) use settlement::{LoroTurnSettlement, TurnSettlementHook, take_settled_turn_ids};

type SteerLockMap = Arc<Mutex<BTreeMap<(String, String), Arc<tokio::sync::Mutex<()>>>>>;
pub(crate) type PreviewCleanupCallback = Arc<
    dyn Fn(&WorkspaceId, &str, &str, Option<PathBuf>, Arc<crate::tonbo_hold::TonboHoldManager>)
        + Send
        + Sync,
>;
pub(crate) type InteractionResolvedCallback =
    Arc<dyn Fn(&WorkspaceId, &str, Option<&str>, &str, &[Value], Option<&str>, bool) + Send + Sync>;
pub(crate) type PluginMcpResolveCallback = Arc<
    dyn Fn(crate::plugin_mcp::PluginMcpTurnBindingRequest) -> PortResult<Vec<McpServerMount>>
        + Send
        + Sync,
>;
pub(crate) type PluginMcpReleaseCallback = Arc<dyn Fn(&WorkspaceId, &str, bool) + Send + Sync>;
pub(crate) type WorkflowProviderAcquireCallback = Arc<
    dyn Fn(
            crate::plugin_workflow_provider::WorkflowProviderAcquireRequest,
        ) -> PortResult<crate::plugin_workflow_provider::WorkflowProviderLease>
        + Send
        + Sync,
>;
pub(crate) type WorkflowProviderReleaseCallback = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone)]
pub(crate) struct LoroSessionRunner {
    pub(crate) deps: Arc<DaemonDependencies>,
    pub(crate) data_plane: Arc<dyn DataPlaneSyncPort>,
    attachments: Arc<dyn SessionAttachmentPort>,
    pub(crate) push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    pub(crate) roost_mutated: Arc<RwLock<Option<RoostMutatedCallback>>>,
    settlement_hook: Arc<RwLock<Option<TurnSettlementHook>>>,
    supervisor_wake: Arc<RwLock<Option<SupervisorWakeCallback>>>,
    preview_cleanup: Arc<RwLock<Option<PreviewCleanupCallback>>>,
    interaction_resolved: Arc<RwLock<Option<InteractionResolvedCallback>>>,
    plugin_mcp_resolve: Arc<RwLock<Option<PluginMcpResolveCallback>>>,
    plugin_mcp_release: Arc<RwLock<Option<PluginMcpReleaseCallback>>>,
    workflow_provider_acquire: Arc<RwLock<Option<WorkflowProviderAcquireCallback>>>,
    workflow_provider_release: Arc<RwLock<Option<WorkflowProviderReleaseCallback>>>,
    workflow_provider_leases: Arc<Mutex<BTreeMap<(String, String), String>>>,
    pub(crate) host_instance: Arc<RwLock<Option<String>>>,
    pub(crate) lifecycle_tracker: Arc<Mutex<crate::session_cleanup::SessionLifecycleTracker>>,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    pub(crate) mcp_workspace_trust: Option<McpWorkspaceTrust>,
    pub(crate) e2ee_gateway: Option<std::sync::Weak<crate::E2eeRemoteRpcGateway>>,
    pub(crate) human_speakers: Arc<crate::prompt_provenance::HumanSpeakerTracker>,
    pub(crate) mcp_http_relay: Option<HttpRelayPreparer>,
    pub(crate) local_e2ee_control: Arc<RwLock<Option<Arc<dyn crate::LocalE2eeControlPort>>>>,
    tonbo_hold: Arc<RwLock<Arc<crate::tonbo_hold::TonboHoldManager>>>,
    pub(crate) data_dir: Option<PathBuf>,
    settling_timeout: Duration,
    permission_timeout: Arc<RwLock<Option<Duration>>>,
    history_sync_timeout: Arc<RwLock<Duration>>,
    degraded_retry_delay: Arc<RwLock<Duration>>,
    offered_message_wait: Arc<RwLock<Duration>>,
    cancel_drain_timeout: Duration,
    pub(crate) slots: Arc<Mutex<SessionSlotMap>>,
    steer_locks: SteerLockMap,
    pending_handoffs: Arc<Mutex<BTreeSet<(String, String, String)>>>,
    queue_lease_checks: Arc<Mutex<BTreeMap<(String, String), CancellationToken>>>,
    known_workspaces: Arc<Mutex<BTreeSet<String>>>,
    rpc_pending_turns: Arc<Mutex<RpcPendingTurnMap>>,
    pub(crate) goal_prompt_controls: Arc<Mutex<BTreeMap<String, lody_ports::AcpGoalPromptControl>>>,
    terminal_turns: Arc<Mutex<TerminalTurnMap>>,
    pre_start_canceled_turns: Arc<Mutex<PreStartCanceledMap>>,
    seen_cancel_markers: SeenCancelMarkerMap,
    startup_recovered_sessions: Arc<Mutex<BTreeSet<(String, String, String)>>>,
    cleaned_deleted_session_rows: Arc<Mutex<BTreeSet<(String, String)>>>,
    meta_lifecycle: Arc<WorkspaceMetaLifecycleState>,
    local_project_delete: Arc<LocalProjectDeleteCoordinator>,
    pub(crate) agent_republish_workers:
        Arc<Mutex<BTreeMap<String, Arc<room_sync::AgentRepublishWorkerSignal>>>>,
    archived_sessions: Arc<RwLock<Option<ArchiveTombstoneMap>>>,
    provider_quota_updates: crate::rate_limits::ProviderQuotaRevisions,
    warm_agent_seq: Arc<AtomicU64>,
    rpc_offer_seq: Arc<AtomicU64>,
    background_tasks: Arc<Mutex<BTreeMap<u64, tokio::task::JoinHandle<()>>>>,
    next_background_task_id: Arc<AtomicU64>,
    pending_evidence_backoff: Arc<Mutex<BTreeMap<(String, String), PendingEvidenceBackoffState>>>,
    pub(crate) diff_stats: Arc<crate::turn_diff_stats::DiffStatsCoordinator>,
    pub(crate) gc_state: Arc<crate::session_gc::SessionGcState>,
    pub(crate) remote_sync: Arc<RwLock<Option<Arc<dyn lody_ports::RemoteSyncHandle>>>>,
    pub(crate) notifications: Arc<crate::notifications::NotificationDispatcher>,
    pub(crate) usage: Arc<crate::session_usage::SessionUsageCoordinator>,
    pub(crate) native_archive: Arc<crate::native_session_archive::NativeArchiveSyncState>,
    pub(crate) git_identity_cache: Arc<crate::git_identity::GitIdentityCache>,
    pub(crate) git_cred_brokers: Arc<crate::git_credential_broker::WorkspaceBrokerRegistry>,
    pub(crate) worktree_archive: Arc<crate::worktree_archive::WorktreeArchiveState>,
    pub(crate) shutdown_token: CancellationToken,
    #[cfg(test)]
    pub(crate) inject_drain_panic: Arc<std::sync::atomic::AtomicBool>,
}

impl LoroSessionRunner {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        deps: Arc<DaemonDependencies>,
        data_plane: Arc<dyn DataPlaneSyncPort>,
        attachments: Arc<dyn SessionAttachmentPort>,
        mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
        mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
        settling_timeout: Duration,
        permission_timeout: impl Into<Option<Duration>>,
        cancel_drain_timeout: Duration,
    ) -> Self {
        let default_hold = Arc::new(crate::tonbo_hold::TonboHoldManager::noop(Arc::clone(
            &deps.clock,
        )));
        let push_sink = Arc::new(RwLock::new(None));
        let shutdown_token = CancellationToken::new();
        let diff_stats = Arc::new(crate::turn_diff_stats::DiffStatsCoordinator::new(
            Arc::clone(&deps),
            Arc::new(RwLock::new(Some(Arc::clone(&data_plane)))),
            Arc::clone(&push_sink),
            None,
            shutdown_token.clone(),
        ));
        let remote_sync = Arc::new(RwLock::new(None));
        let notifications = Arc::new(crate::notifications::NotificationDispatcher::new(
            Arc::clone(&deps.engine),
            Arc::clone(&deps.projects),
            Arc::clone(&deps.inbox),
            deps.machine_id.clone(),
            Arc::clone(&deps.clock),
            deps.backend.clone(),
            Arc::clone(&data_plane),
            Arc::clone(&push_sink),
            Arc::clone(&remote_sync),
            None,
        ));
        Self {
            deps,
            data_plane,
            attachments,
            push_sink,
            roost_mutated: Arc::new(RwLock::new(None)),
            settlement_hook: Arc::new(RwLock::new(None)),
            supervisor_wake: Arc::new(RwLock::new(None)),
            preview_cleanup: Arc::new(RwLock::new(None)),
            interaction_resolved: Arc::new(RwLock::new(None)),
            plugin_mcp_resolve: Arc::new(RwLock::new(None)),
            plugin_mcp_release: Arc::new(RwLock::new(None)),
            workflow_provider_acquire: Arc::new(RwLock::new(None)),
            workflow_provider_release: Arc::new(RwLock::new(None)),
            workflow_provider_leases: Arc::new(Mutex::new(BTreeMap::new())),
            host_instance: Arc::new(RwLock::new(None)),
            lifecycle_tracker: Arc::new(Mutex::new(
                crate::session_cleanup::SessionLifecycleTracker::default(),
            )),
            mcp_endpoint,
            mcp_stdio_mount_builder,
            mcp_workspace_trust: None,
            e2ee_gateway: None,
            human_speakers: Arc::new(crate::prompt_provenance::HumanSpeakerTracker::default()),
            mcp_http_relay: None,
            data_dir: None,
            settling_timeout,
            permission_timeout: Arc::new(RwLock::new(permission_timeout.into())),
            history_sync_timeout: Arc::new(RwLock::new(DEFAULT_HISTORY_SYNC_TIMEOUT)),
            degraded_retry_delay: Arc::new(RwLock::new(Duration::from_millis(
                crate::turn_robustness::DEGRADED_ACP_STARTUP_RETRY_DELAY_MS,
            ))),
            offered_message_wait: Arc::new(RwLock::new(DEFAULT_OFFERED_MESSAGE_WAIT)),
            cancel_drain_timeout,
            slots: Arc::new(Mutex::new(BTreeMap::new())),
            steer_locks: Arc::new(Mutex::new(BTreeMap::new())),
            pending_handoffs: Arc::new(Mutex::new(BTreeSet::new())),
            queue_lease_checks: Arc::new(Mutex::new(BTreeMap::new())),
            known_workspaces: Arc::new(Mutex::new(BTreeSet::new())),
            rpc_pending_turns: Arc::new(Mutex::new(BTreeMap::new())),
            goal_prompt_controls: Arc::new(Mutex::new(BTreeMap::new())),
            terminal_turns: Arc::new(Mutex::new(BTreeMap::new())),
            pre_start_canceled_turns: Arc::new(Mutex::new(BTreeMap::new())),
            seen_cancel_markers: Arc::new(Mutex::new(BTreeMap::new())),
            startup_recovered_sessions: Arc::new(Mutex::new(BTreeSet::new())),
            cleaned_deleted_session_rows: Arc::new(Mutex::new(BTreeSet::new())),
            meta_lifecycle: Arc::new(WorkspaceMetaLifecycleState::default()),
            local_project_delete: Arc::new(LocalProjectDeleteCoordinator::default()),
            agent_republish_workers: Arc::new(Mutex::new(BTreeMap::new())),
            archived_sessions: Arc::new(RwLock::new(None)),
            provider_quota_updates: Arc::new(Mutex::new(BTreeMap::new())),
            local_e2ee_control: Arc::new(RwLock::new(None)),
            tonbo_hold: Arc::new(RwLock::new(default_hold)),
            warm_agent_seq: Arc::new(AtomicU64::new(1)),
            rpc_offer_seq: Arc::new(AtomicU64::new(0)),
            background_tasks: Arc::new(Mutex::new(BTreeMap::new())),
            next_background_task_id: Arc::new(AtomicU64::new(1)),
            pending_evidence_backoff: Arc::new(Mutex::new(BTreeMap::new())),
            diff_stats,
            gc_state: Arc::new(crate::session_gc::SessionGcState::new()),
            remote_sync,
            notifications,
            usage: Arc::new(crate::session_usage::SessionUsageCoordinator::new()),
            native_archive: Arc::new(
                crate::native_session_archive::NativeArchiveSyncState::default(),
            ),
            git_identity_cache: Arc::new(crate::git_identity::GitIdentityCache::default()),
            git_cred_brokers: Arc::new(
                crate::git_credential_broker::WorkspaceBrokerRegistry::default(),
            ),
            worktree_archive: Arc::new(crate::worktree_archive::WorktreeArchiveState::default()),
            shutdown_token,
            #[cfg(test)]
            inject_drain_panic: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    pub(crate) fn history_sink_for(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
    ) -> LoroHistorySink {
        LoroHistorySink {
            data_plane: Arc::clone(&self.data_plane),
            push_sink: Arc::clone(&self.push_sink),
            roost_mutated: Arc::clone(&self.roost_mutated),
            clock: Arc::clone(&self.deps.clock),
            workspace_id: workspace_id.clone(),
            session_id: session_id.to_string(),
            is_roost,
            writer: None,
            unconfirmed_write_error: Arc::new(Mutex::new(None)),
            pending_tool_details: Arc::new(Mutex::new(Default::default())),
            worktree: Some(Arc::clone(&self.deps.worktree)),
            data_dir: self.data_dir().map(Path::to_path_buf),
        }
    }

    fn step_slot(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        session_id: &str,
        event: KernelEvent,
        stage: &'static str,
    ) -> Vec<KernelAction> {
        self.step_locked(&mut slot.lock(), session_id, event, stage)
    }

    fn step_locked(
        &self,
        guard: &mut SessionSlot,
        session_id: &str,
        event: KernelEvent,
        stage: &'static str,
    ) -> Vec<KernelAction> {
        let started_mono = self.deps.clock.now_monotonic_ms().as_u64();
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        guard.state.permission_timeout_ms = self.current_permission_timeout_ms();
        guard.state.last_observed_clock_ms = now_ms;
        guard.last_activity_ms = Some(now_ms);
        let phase_before = guard.state.phase.name();
        let activity_before = guard.state.native_activity;
        let turn_id_before = active_turn_id(&guard.state).map(ToOwned::to_owned);
        if matches!(
            event,
            KernelEvent::CancelRequested { .. }
                | KernelEvent::ArchiveRequested
                | KernelEvent::SubmitInput { .. }
        ) {
            guard.pending_native_completion = None;
        }
        let (_, actions) = step(&mut guard.state, event);
        if guard.state.is_archived() {
            guard.pending_native_completion = None;
        }
        if guard.state.native_activity != activity_before {
            let warm_exited = guard
                .warm
                .as_ref()
                .is_none_or(|w| w.exited.load(Ordering::SeqCst));
            guard
                .native_watch_tx
                .send_replace((guard.state.native_activity, warm_exited));
        }
        let phase_after = guard.state.phase.name();
        let duration_ms = self
            .deps
            .clock
            .now_monotonic_ms()
            .as_u64()
            .saturating_sub(started_mono);
        trace_kernel_step(
            session_id,
            turn_id_before
                .as_deref()
                .or_else(|| active_turn_id(&guard.state)),
            phase_before,
            phase_after,
            stage,
            if actions.is_empty() { "noop" } else { "step" },
            duration_ms,
        );
        guard.sync_work_hold(session_id);
        actions
    }

    pub(crate) fn notify_room(&self, workspace_id: &str, room: DataPlaneRoom) {
        if let Some(sink) = self.push_sink.read().clone() {
            sink.notify_room_updated(workspace_id, room);
        }
    }

    fn push_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>) {
        if let Some(sink) = self.push_sink.read().clone() {
            sink.push_session_presence(workspace_id, session_id, status);
        }
    }

    pub(crate) fn notify_room_changed(&self, workspace_id: &WorkspaceId, room: &DataPlaneRoom) {
        self.note_known_workspace(workspace_id);
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let runner = self.clone();
        let ws = workspace_id.clone();
        if matches!(room, DataPlaneRoom::Meta) {
            if !self.meta_lifecycle.try_begin_meta_scan(&workspace_id.0) {
                return;
            }
            struct MetaScanGateGuard {
                state: Arc<WorkspaceMetaLifecycleState>,
                workspace_id: String,
                completed: bool,
            }
            impl MetaScanGateGuard {
                fn finish(mut self) {
                    self.completed = true;
                }
            }
            impl Drop for MetaScanGateGuard {
                fn drop(&mut self) {
                    if !self.completed {
                        self.state.abort_meta_scan(&self.workspace_id);
                    }
                }
            }
            let gate_guard = MetaScanGateGuard {
                state: Arc::clone(&self.meta_lifecycle),
                workspace_id: workspace_id.0.clone(),
                completed: false,
            };
            self.spawn_tracked_task(&handle, async move {
                let guard = gate_guard;
                loop {
                    runner
                        .handle_room_changed(ws.clone(), DataPlaneRoom::Meta)
                        .await;
                    if runner.shutdown_token.is_cancelled()
                        || !runner.meta_lifecycle.finish_or_continue_meta_scan(&ws.0)
                    {
                        guard.finish();
                        break;
                    }
                }
            });
            return;
        }
        let room_owned = room.clone();
        self.spawn_tracked_task(&handle, async move {
            runner.handle_room_changed(ws, room_owned).await;
        });
    }

    #[cfg(test)]
    pub(crate) async fn handle_kernel_event(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        event: KernelEvent,
    ) -> Vec<KernelAction> {
        let slot = self.slot_for(workspace_id, session_id);
        let actions = self.step_slot(&slot, session_id, event, "external_kernel_event");
        let is_roost = slot.lock().is_roost;
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        for action in &actions {
            self.execute_background_or_config_action(&slot, &sink, action)
                .await;
        }
        actions
    }

    pub(crate) fn live_status(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        include_activity: bool,
    ) -> SessionLiveStatus {
        self.live_status_inner(workspace_id, session_id, include_activity, false)
    }

    pub(crate) fn cached_live_status(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> SessionLiveStatus {
        self.live_status_inner(workspace_id, session_id, true, true)
    }

    fn live_status_inner(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        include_activity: bool,
        cached_only: bool,
    ) -> SessionLiveStatus {
        let now = self.deps.clock.now_epoch_ms().as_u64();
        let slot_opt = {
            let map = self.slots.lock();
            if workspace_id.0 == "*" || workspace_id.0.is_empty() {
                map.iter()
                    .find(|((_, sid), _)| sid == session_id)
                    .map(|((ws, _), s)| (WorkspaceId(ws.clone()), Arc::clone(s)))
            } else {
                map.get(&(workspace_id.0.clone(), session_id.to_string()))
                    .map(|s| (workspace_id.clone(), Arc::clone(s)))
            }
        };
        let include_activity = include_activity && (!cached_only || slot_opt.is_some());
        build_live_status_from_slot(
            slot_opt,
            workspace_id,
            session_id,
            include_activity,
            now,
            &self.data_plane,
        )
    }

    /// Run recovery on the same serialized drain that will consume the next input.
    /// Metadata and history can arrive separately after a restart.
    async fn reconcile_session_startup_processing(
        &self,
        workspace_id: &WorkspaceId,
        meta: &LoroMetaSessionInfo,
    ) -> bool {
        let Some(turn_id) = meta.processing_user_msg_id.as_deref() else {
            return false;
        };
        let key = (
            workspace_id.0.clone(),
            meta.session_id.clone(),
            turn_id.to_string(),
        );
        if self.startup_recovered_sessions.lock().contains(&key) {
            return false;
        }
        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let sink = self.history_sink_for(workspace_id, &meta.session_id, is_roost);
        let encrypted = self.is_workspace_encrypted(workspace_id);
        let receipt = if !encrypted && let Some(user) = meta.owner_user_id.as_deref() {
            let Ok(progress) = self.queue_step(
                workspace_id,
                &meta.session_id,
                user,
                lody_ports::input_queue::QueueStep::Lookup { input_id: turn_id },
            ) else {
                return false;
            };
            progress.receipt
        } else {
            None
        };
        if reconcile_loro_session_startup_processing(
            &sink,
            encrypted,
            meta,
            turn_id,
            receipt.as_ref(),
        )
        .await
        {
            self.startup_recovered_sessions.lock().insert(key);
            return true;
        }
        false
    }

    pub(crate) fn schedule_session_drain(&self, workspace_id: WorkspaceId, session_id: String) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let existing_archived = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.clone()))
            .and_then(|slot| {
                let mut guard = slot.lock();
                if guard.ownership_lost || guard.stopping {
                    guard.drain_rescan_requested = true;
                    return Some(true);
                }
                if !guard.state.is_archived() {
                    return None;
                }
                if guard.drain_active {
                    guard.drain_rescan_requested = true;
                    Some(true)
                } else {
                    Some(false)
                }
            });
        match existing_archived {
            Some(true) => return,
            Some(false) => {
                let restored = self
                    .data_plane
                    .read_session_meta_entry(&workspace_id, &session_id)
                    .ok()
                    .flatten()
                    .is_some_and(|info| {
                        info.machine_id == self.deps.machine_id.0
                            && !info.is_archived
                            && !info.is_deleted
                    });
                if !restored {
                    return;
                }
                evict_archived_idle_slot(&self.slots, &workspace_id, &session_id);
            }
            None => {}
        }

        // Acquire/create the slot and arm `drain_active` / `drain_rescan_requested` under the
        // `slots` lock so `evict_slot_and_take_rescan` cannot evict a dying slot between lookup
        // and recording a late rescan.
        self.note_known_workspace(&workspace_id);
        let encrypted = self.is_workspace_encrypted(&workspace_id);
        let perm_ms = self.current_permission_timeout_ms();
        let (slot, should_spawn) = {
            let mut map = self.slots.lock();
            let slot = Arc::clone(
                map.entry((workspace_id.0.clone(), session_id.clone()))
                    .or_insert_with(|| {
                        Arc::new(Mutex::new(SessionSlot::new(
                            &session_id,
                            encrypted,
                            perm_ms,
                        )))
                    }),
            );
            let should_spawn = {
                let mut guard = slot.lock();
                guard.set_tonbo_hold(self.current_tonbo_hold());
                guard.state.workspace_encrypted = encrypted;
                guard.state.permission_timeout_ms = perm_ms;
                if self.shutdown_token.is_cancelled() {
                    false
                } else if guard.ownership_lost {
                    guard.drain_rescan_requested = true;
                    false
                } else if guard.state.is_archived() {
                    false
                } else if guard.drain_active {
                    guard.drain_rescan_requested = true;
                    false
                } else {
                    guard.set_drain_active(true);
                    guard.drain_rescan_requested = false;
                    true
                }
            };
            (slot, should_spawn)
        };
        if !should_spawn {
            return;
        }
        let runner = self.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            self.spawn_tracked_task(&handle, async move {
                let slot_on_panic = Arc::clone(&slot);
                let ws_log = workspace_id.0.clone();
                let sid_log = session_id.clone();
                if let Err(payload) =
                    futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
                        runner.drain_session_loop(workspace_id, session_id, slot),
                    ))
                    .await
                {
                    let reason = payload
                        .downcast_ref::<&str>()
                        .copied()
                        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                        .unwrap_or("non-string panic payload");
                    lody_telemetry::tracing::error!(
                        workspace_id = %ws_log,
                        session_id = %sid_log,
                        reason,
                        "session drain loop panicked; releasing busy state"
                    );
                    let warm = {
                        let mut guard = slot_on_panic.lock();
                        if guard.state.is_busy() {
                            let _actions = runner.step_locked(
                                &mut guard,
                                &sid_log,
                                KernelEvent::ShutdownRequested,
                                "drain_loop_panic",
                            );
                        }
                        guard.set_drain_active(false);
                        guard.in_flight_turn_id = None;
                        guard.in_flight_turn_settled = false;
                        guard.in_flight_human_requester = None;
                        guard.input_owner = None;
                        guard.turn_cancel.cancel();
                        guard.resolve_cancel_waiters();
                        guard.sync_work_hold(&sid_log);
                        guard.warm.take()
                    };
                    if let Some(w) = warm {
                        w.active_generation.store(0, Ordering::SeqCst);
                        let port = Arc::clone(&w.port);
                        drop(tokio::task::spawn_blocking(move || {
                            port.terminate()
                                .log_debug_if_err("loro_runner.drain_panic_terminate");
                        }));
                    }
                }
            });
        }
    }

    fn mark_slot_ownership_lost(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        pre_meta_read_seq: u64,
    ) {
        let retained_newer = self.clear_rpc_pending_turns_before_ownership_loss(
            workspace_id,
            session_id,
            pre_meta_read_seq,
        );
        self.clear_startup_recovery_for_session(&workspace_id.0, session_id);
        let mut guard = slot.lock();
        guard.ownership_lost = true;
        if retained_newer {
            guard.drain_rescan_requested = true;
        }
    }

    async fn finish_archived_drain_and_reschedule(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        rescan_requested: bool,
    ) {
        let (ownership_lost, retire_lock) = {
            let guard = slot.lock();
            (guard.ownership_lost, Arc::clone(&guard.retire_lock))
        };
        if ownership_lost {
            let _retire_guard = retire_lock.lock().await;
            let should_release_warm = {
                let guard = slot.lock();
                guard.ownership_lost && (guard.warm.is_some() || guard.idle_pump.is_some())
            };
            if should_release_warm {
                SessionSlot::stop_idle_pump(slot).await;
                SessionSlot::retire_warm_from_slot(slot, None).await;
                let mut guard = slot.lock();
                guard.resolved_workdir = None;
                drop(guard.worktree_lease.take());
            }
            let (evicted, took_rescan) =
                evict_slot_and_take_rescan(&self.slots, workspace_id, session_id, slot);
            if evicted {
                self.push_presence(&workspace_id.0, session_id, None);
            }
            if rescan_requested || (evicted && took_rescan) {
                self.reschedule_if_owned_in_meta(workspace_id, session_id)
                    .await;
            }
            return;
        }

        if evict_slot_if_same(&self.slots, workspace_id, session_id, slot) {
            self.push_presence(&workspace_id.0, session_id, None);
        }
        if rescan_requested {
            self.reschedule_if_owned_in_meta(workspace_id, session_id)
                .await;
        }
    }

    async fn drain_session_loop(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        slot: Arc<Mutex<SessionSlot>>,
    ) {
        let mut wake_guard = DrainSupervisorWakeGuard::new(&self.supervisor_wake, &workspace_id);
        let mut drain_guard = DrainActiveGuard {
            slot: Arc::clone(&slot),
            armed: true,
        };
        #[cfg(test)]
        if self.inject_drain_panic.swap(false, Ordering::SeqCst) {
            panic!("injected drain session loop panic");
        }
        let mut skip_auto_promote = false;
        'drain: loop {
            {
                let mut guard = slot.lock();
                if self.shutdown_token.is_cancelled() || guard.ownership_lost || guard.stopping {
                    break;
                }
                guard.drain_rescan_requested = false;
            }
            let pre_meta_read_seq = self.rpc_offer_seq.load(Ordering::SeqCst);
            let meta = match dp_read_session_meta_entry(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                session_id.clone(),
            )
            .await
            {
                Ok(Some(info)) if info.machine_id == self.deps.machine_id.0 => info,
                Ok(Some(_)) => {
                    // Current machine definitively lost execution ownership to another machine.
                    self.mark_slot_ownership_lost(
                        &workspace_id,
                        &session_id,
                        &slot,
                        pre_meta_read_seq,
                    );
                    break;
                }
                Ok(None) => {
                    log_turn_warn(
                        &workspace_id.0,
                        &session_id,
                        "",
                        None,
                        "drain_meta_missing",
                        "",
                    );
                    break;
                }
                Err(err) => {
                    log_turn_warn(
                        &workspace_id.0,
                        &session_id,
                        "",
                        None,
                        "drain_meta_read_failed",
                        &err.to_string(),
                    );
                    break;
                }
            };
            if meta.is_deleted {
                self.mark_slot_ownership_lost(&workspace_id, &session_id, &slot, pre_meta_read_seq);
                break;
            }
            if meta.is_archived || self.shutdown_token.is_cancelled() {
                break;
            }

            let is_roost = meta.history_backend.as_deref() == Some("roost");
            slot.lock().is_roost = is_roost;
            // This drain owns ordinary execution, and the separate Steer
            // guard excludes any provider submission still in flight.
            if meta.message_queue_updated_at.is_some()
                && !self.is_workspace_encrypted(&workspace_id)
                && let Some(user) = meta.owner_user_id.as_deref()
                && let Ok(_guard) = self
                    .steer_lock_for(&workspace_id, &session_id)
                    .try_lock_owned()
            {
                self.queue_step(
                    &workspace_id,
                    &session_id,
                    user,
                    lody_ports::input_queue::QueueStep::Recover,
                )
                .log_warn_if_err("input.recover");
            }
            if self
                .reconcile_session_startup_processing(&workspace_id, &meta)
                .await
            {
                // Re-read Meta after startup recovery so continuation execution sees the updated
                // `latestUserMsgId` / `lastHandledUserMsgId` / cleared `processingUserMsgId`.
                continue;
            }

            if self.shutdown_token.is_cancelled() || slot.lock().ownership_lost {
                break;
            }
            let check_late_doc = std::mem::take(&mut slot.lock().doc_repair_requested)
                || self.has_terminal_turns(&workspace_id, &session_id);
            if check_late_doc {
                self.reconcile_late_settled_doc_entries(
                    &slot,
                    &workspace_id,
                    &session_id,
                    &meta,
                    is_roost,
                )
                .await;
            }
            if self.shutdown_token.is_cancelled() || slot.lock().ownership_lost {
                break;
            }
            let pending = dp_read_pending_turns(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                session_id.clone(),
            )
            .await;

            let mut selected_pending = None;
            for turn in pending {
                self.remove_rpc_pending_turn(&workspace_id.0, &session_id, &turn.turn_id);
                if let Some((status, _)) =
                    self.settled_turn_outcome(&workspace_id, &session_id, &turn.turn_id)
                {
                    self.repair_late_settled_turn(
                        &slot,
                        &workspace_id,
                        &session_id,
                        is_roost,
                        rpc_turns::LateRepairTarget {
                            turn_id: turn.turn_id,
                            status,
                            expected: rpc_turns::LateRepairExpectation {
                                row_status: Some(turn.status),
                                exact_row_status: false,
                                turn_stamp: None,
                                check_turn_stamp: false,
                            },
                        },
                    )
                    .await;
                    continue;
                }
                if self.is_pre_start_canceled(&workspace_id, &session_id, &turn.turn_id) {
                    self.record_terminal_turn(
                        &workspace_id,
                        &session_id,
                        &turn.turn_id,
                        "canceled",
                        false,
                    );
                    self.mark_canceled_pending_user_turn_if_owned(
                        &workspace_id,
                        &session_id,
                        &turn.turn_id,
                        is_roost,
                    )
                    .await;
                    self.emit_turn_settlement(LoroTurnSettlement::canceled(
                        &workspace_id,
                        &session_id,
                        vec![turn.turn_id.clone()],
                        &format!("assistant-{}", turn.turn_id),
                        false,
                        "Turn cancelled before start",
                    ));
                    continue;
                }
                selected_pending = Some(turn);
                break;
            }

            if selected_pending.is_none()
                && !skip_auto_promote
                && !self.shutdown_token.is_cancelled()
                && self
                    .promote_first_queued(&workspace_id, &session_id, is_roost, &slot, None)
                    .await
            {
                continue;
            }

            let (next_turn, from_history) = if let Some(turn) = selected_pending {
                (Some((turn, None)), true)
            } else {
                match self
                    .take_next_rpc_pending_turn(
                        &workspace_id,
                        &session_id,
                        is_roost,
                        &slot,
                        skip_auto_promote,
                    )
                    .await
                {
                    Ok(rpc_turns::RpcPendingTurnPick::Offer(offer)) => {
                        (Some((offer.turn.clone(), Some(*offer))), false)
                    }
                    Ok(rpc_turns::RpcPendingTurnPick::YieldToDrain) => continue,
                    Ok(rpc_turns::RpcPendingTurnPick::None) => (None, false),
                    Err(err) => {
                        lody_telemetry::tracing::warn!(error = %err, "RPC history check failed");
                        break;
                    }
                }
            };

            if let Some((turn, offer)) = next_turn {
                if self.shutdown_token.is_cancelled() {
                    break;
                }
                if from_history
                    && let Ok(Some(entry)) = if is_roost {
                        self.data_plane.roost_read_raw_entry(
                            &workspace_id,
                            &session_id,
                            &turn.turn_id,
                        )
                    } else {
                        self.data_plane.read_loro_session_history_entry(
                            &workspace_id,
                            &session_id,
                            &turn.turn_id,
                        )
                    }
                    && crate::loro_cancel::is_human_history_entry(&entry)
                {
                    self.unpause_session_inbox(&workspace_id, &session_id);
                }
                let turn_id = turn.turn_id.clone();
                let exec_outcome = self
                    .execute_turn(
                        &workspace_id,
                        &session_id,
                        &meta,
                        turn,
                        offer
                            .as_ref()
                            .map_or(&OfferAuthority::Unverified, |offer| &offer.authority),
                        &slot,
                    )
                    .await;
                if exec_outcome == TurnExecOutcome::PendingEvidence {
                    if let Some(offer) = offer {
                        self.return_rpc_offer(&workspace_id, &session_id, offer);
                    }
                    self.schedule_delayed_pending_evidence_recheck(
                        workspace_id.clone(),
                        session_id.clone(),
                        turn_id,
                    );
                    break;
                }
                self.clear_pending_evidence_backoff(&workspace_id, &session_id);
                wake_guard.ran_any_turn = true;
                let (was_cancelled, was_interrupt, inbox_paused) = {
                    let mut guard = slot.lock();
                    let cancelled =
                        guard.state.live_snapshot().state == "idle" && guard.interrupt_cancel;
                    let cancel_sig = guard.turn_cancel.is_cancelled();
                    let interrupt = std::mem::take(&mut guard.interrupt_cancel);
                    (cancel_sig || cancelled, interrupt, guard.state.inbox.paused)
                };
                // A message accepted after Stop has already lifted the pause.
                skip_auto_promote = was_cancelled && !was_interrupt && inbox_paused;
                if !skip_auto_promote
                    && !self.shutdown_token.is_cancelled()
                    && self
                        .promote_first_queued(&workspace_id, &session_id, is_roost, &slot, None)
                        .await
                {
                    continue;
                }
                continue;
            }

            if !skip_auto_promote
                && !self.shutdown_token.is_cancelled()
                && self
                    .promote_first_queued(&workspace_id, &session_id, is_roost, &slot, None)
                    .await
            {
                continue;
            }
            self.clear_pending_evidence_backoff(&workspace_id, &session_id);

            // An idle drain must check history once more. Keep ownership, release the
            // slot during the read and check for racing Stop, handoff and wakeups again
            // under the same lock that clears drain_active.
            let mut pending_read = None;
            let (exited_archived, rescan_req) = loop {
                {
                    let mut guard = slot.lock();
                    if guard.stopping {
                        guard.set_drain_active(false);
                        drain_guard.armed = false;
                        return;
                    }
                    if self.shutdown_token.is_cancelled()
                        || guard.state.is_archived()
                        || guard.ownership_lost
                    {
                        let archived = guard.state.is_archived() || guard.ownership_lost;
                        let rescan = if guard.ownership_lost {
                            false
                        } else {
                            std::mem::take(&mut guard.drain_rescan_requested)
                        };
                        guard.set_drain_active(false);
                        drain_guard.armed = false;
                        break (archived, rescan);
                    }
                    if guard.drain_rescan_requested
                        || guard.doc_repair_requested
                        || pending_read == Some(true)
                        || self.has_rpc_pending_turn(&workspace_id.0, &session_id)
                    {
                        // Mirror current inbox pause state so Stop still blocks
                        // unrelated drafts, while an accepted new enqueue can drain.
                        skip_auto_promote = guard.state.inbox.paused;
                        guard.drain_rescan_requested = false;
                        continue 'drain;
                    }
                    if pending_read.is_some() {
                        guard.set_drain_active(false);
                        drain_guard.armed = false;
                        return;
                    }
                }
                let pending = dp_read_pending_turns(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    session_id.clone(),
                )
                .await;
                pending_read = Some(!pending.is_empty());
            };
            if exited_archived {
                self.finish_archived_drain_and_reschedule(
                    &workspace_id,
                    &session_id,
                    &slot,
                    rescan_req,
                )
                .await;
            }
            return;
        }
        let (exited_archived, rescan_req) = {
            let mut guard = slot.lock();
            if guard.stopping {
                // The stopper evicts this slot and honours a pending rescan.
                guard.set_drain_active(false);
                drain_guard.armed = false;
                return;
            }
            let archived = guard.state.is_archived() || guard.ownership_lost;
            let rescan = if guard.ownership_lost {
                false
            } else {
                std::mem::take(&mut guard.drain_rescan_requested)
            };
            guard.set_drain_active(false);
            drain_guard.armed = false;
            (archived, rescan)
        };
        if exited_archived {
            self.finish_archived_drain_and_reschedule(
                &workspace_id,
                &session_id,
                &slot,
                rescan_req,
            )
            .await;
        } else {
            evict_unstarted_idle_slot(&self.slots, &workspace_id, &session_id, &slot);
        }
    }

    pub(super) async fn promote_first_queued(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        slot: &Arc<Mutex<SessionSlot>>,
        expected_user_turn_id: Option<&str>,
    ) -> bool {
        {
            let guard = slot.lock();
            if guard.ownership_lost || guard.state.is_archived() {
                return false;
            }
        }
        let Some(fresh_meta) = self
            .lookup_owned_session_meta(workspace_id, session_id)
            .await
        else {
            return false;
        };
        if fresh_meta.is_archived || fresh_meta.is_deleted {
            return false;
        }
        if expected_user_turn_id.is_none()
            && fresh_meta.message_queue_updated_at.is_some()
            && let Some(user) = fresh_meta.owner_user_id.as_deref()
            && self
                .advance_owned_queue(workspace_id, session_id, user, true)
                .await
        {
            return true;
        }
        promote_first_queued_loro(
            &self.deps,
            &self.data_plane,
            &self.push_sink,
            &self.roost_mutated,
            workspace_id,
            session_id,
            is_roost,
            slot,
            expected_user_turn_id,
        )
        .await
    }

    async fn lookup_owned_session_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<LoroMetaSessionInfo> {
        dp_lookup_owned_session_meta(
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
            self.deps.machine_id.0.clone(),
        )
        .await
    }

    async fn execute_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        meta: &LoroMetaSessionInfo,
        turn: LoroPendingUserTurn,
        offered_by: &OfferAuthority,
        slot: &Arc<Mutex<SessionSlot>>,
    ) -> TurnExecOutcome {
        let outcome = self
            .execute_turn_body(workspace_id, session_id, meta, turn, offered_by, slot)
            .await;
        self.reconcile_post_turn_idle_pump(workspace_id, session_id, slot);
        outcome
    }

    async fn execute_turn_body(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        meta: &LoroMetaSessionInfo,
        turn: LoroPendingUserTurn,
        offered_by: &OfferAuthority,
        slot: &Arc<Mutex<SessionSlot>>,
    ) -> TurnExecOutcome {
        SessionSlot::stop_idle_pump(slot).await;
        if slot.lock().ownership_lost
            || slot.lock().state.is_archived()
            || self.shutdown_token.is_cancelled()
        {
            return TurnExecOutcome::Completed;
        }

        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let turn_id = turn.turn_id.clone();
        let assistant_id = format!("assistant-{turn_id}");
        {
            let mut guard = slot.lock();
            guard.in_flight_turn_id = Some(turn_id.clone());
            guard.in_flight_turn_settled = false;
            guard.pre_submit_canceled_turn_id = None;
            guard.absorbed_turn_ids.clear();
            guard.absorbed_turn_ids.push(turn_id.clone());
            guard.active_assistant_id = Some(assistant_id.clone());
            if turn.status == lody_ports::input_queue::OWNED_INPUT_READY {
                guard.input_owner = meta
                    .owner_user_id
                    .as_ref()
                    .map(|user| (assistant_id.clone(), user.clone()));
            }
            guard.sync_work_hold(session_id);
        }
        let _in_flight_guard = InFlightTurnGuard {
            slot: Arc::clone(slot),
            session_id: session_id.to_string(),
        };
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        if self.is_pre_start_canceled(workspace_id, session_id, &turn_id) {
            self.finish_canceled(&turn_id, &assistant_id, None, slot, &sink)
                .await;
            roost_steer::clear_slot_active_assistant_id(slot);
            return TurnExecOutcome::Completed;
        }
        let mut turn = turn;
        let workspace_encrypted = match self.resolve_workspace_mode(workspace_id) {
            Ok(WorkspaceSecurityMode::Plaintext) => false,
            Ok(WorkspaceSecurityMode::Encrypted { .. }) => true,
            Ok(WorkspaceSecurityMode::Unknown) | Err(_) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    session_id,
                    turn_id = %turn_id,
                    "deferring turn until workspace security mode is known"
                );
                roost_steer::clear_slot_active_assistant_id(slot);
                return TurnExecOutcome::PendingEvidence;
            }
        };
        let (raw_turn_entry, meta_fields) = self
            .read_turn_entry_and_meta(workspace_id, session_id, &turn_id, is_roost)
            .await;
        let mut raw_turn_input_cfg = raw_turn_entry
            .as_ref()
            .and_then(|entry| entry.get("inputConfig").cloned());
        let turn_verified = if workspace_encrypted {
            let gateway = self
                .e2ee_gateway
                .as_ref()
                .and_then(std::sync::Weak::upgrade);
            let requester_user_id = || {
                turn.user_id
                    .clone()
                    .unwrap_or_else(|| "local-host".to_string())
            };
            let decision = match offered_by {
                OfferAuthority::Local => {
                    crate::machine_input_intent::TurnAuthDecision::Authorized {
                        requester_user_id: requester_user_id(),
                        signed_input: None,
                    }
                }
                OfferAuthority::Device(device) => match gateway {
                    Some(gateway) => {
                        crate::machine_input_intent::verify_offered_turn(
                            gateway.as_ref(),
                            workspace_id,
                            device,
                            requester_user_id(),
                        )
                        .await
                    }
                    None => crate::machine_input_intent::TurnAuthDecision::PendingEvidence,
                },
                OfferAuthority::Unverified => match (raw_turn_entry.as_ref(), gateway) {
                    (Some(entry), Some(gateway)) => {
                        crate::machine_input_intent::verify_synced_turn_intent(
                            gateway.as_ref(),
                            &self.data_plane,
                            workspace_id,
                            &self.deps.machine_id,
                            session_id,
                            &turn_id,
                            entry,
                            meta_fields.as_ref(),
                        )
                        .await
                    }
                    (None, _) => crate::machine_input_intent::TurnAuthDecision::Refused {
                        code: "e2ee_signature_missing",
                        message: crate::machine_input_intent::E2EE_REFUSAL_SIGNATURE_MISSING,
                    },
                    (Some(_), None) => {
                        crate::machine_input_intent::TurnAuthDecision::PendingEvidence
                    }
                },
            };
            match decision {
                crate::machine_input_intent::TurnAuthDecision::Authorized {
                    requester_user_id,
                    signed_input,
                } => {
                    crate::machine_input_intent::apply_verified_encrypted_turn(
                        &mut turn,
                        &requester_user_id,
                        signed_input.as_ref(),
                    );
                    if let Some(signed_cfg) = signed_input {
                        raw_turn_input_cfg = Some(signed_cfg);
                    }
                    true
                }
                crate::machine_input_intent::TurnAuthDecision::PendingEvidence => {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %workspace_id.0,
                        session_id,
                        turn_id = %turn_id,
                        "deferring encrypted turn until ledger or sharing evidence is readable"
                    );
                    roost_steer::clear_slot_active_assistant_id(slot);
                    return TurnExecOutcome::PendingEvidence;
                }
                crate::machine_input_intent::TurnAuthDecision::Refused { code, message } => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        session_id,
                        turn_id = %turn_id,
                        reason = code,
                        "refusing unauthorized encrypted turn before workdir or agent start"
                    );
                    let _notice_ok = sink
                        .record_chat_failed_notice(
                            &turn_id,
                            &assistant_id,
                            &format!("e2ee-turn-auth-refused-{turn_id}"),
                            code,
                            message,
                            None,
                        )
                        .await;
                    self.finish_simple_failure(&turn_id, &assistant_id, message, slot, &sink)
                        .await;
                    roost_steer::clear_slot_active_assistant_id(slot);
                    return TurnExecOutcome::Completed;
                }
            }
        } else {
            false
        };
        let workflow_provider_acquire = self.workflow_provider_acquire.read().clone();
        let agent_role_id_for_provider = meta_fields.as_ref().and_then(|m| {
            m.get("agentRoleId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        });
        let prepared = match prepare_loro_turn_start(
            &self.deps,
            &self.data_plane,
            self.data_dir.as_deref(),
            workspace_id,
            meta,
            &turn,
            &turn_id,
            &assistant_id,
            workspace_encrypted,
            is_roost,
            &sink,
            slot,
            &self.shutdown_token,
            workflow_provider_acquire.as_ref(),
            agent_role_id_for_provider.as_deref(),
        )
        .await
        {
            Ok(prepared) => prepared,
            Err(reason) => {
                self.finish_prepare_start_failed(&sink, &turn_id, &assistant_id, &reason, slot)
                    .await;
                return TurnExecOutcome::Completed;
            }
        };
        if let Some(lease_id) = prepared.workflow_provider_lease_id {
            self.record_workflow_provider_lease(workspace_id, session_id, lease_id);
        }
        let (mut cfg, cwd, fingerprint) = (prepared.cfg, prepared.cwd, prepared.fingerprint);
        let (managed_profile, session_defaults, gitlab_config_entries) = (
            prepared.managed_profile,
            prepared.session_defaults,
            prepared.gitlab_config_entries,
        );
        if slot.lock().ownership_lost
            || slot.lock().state.is_archived()
            || self.shutdown_token.is_cancelled()
        {
            roost_steer::clear_slot_active_assistant_id(slot);
            return TurnExecOutcome::Completed;
        }
        if self.is_turn_canceled_before_submit(workspace_id, session_id, slot, &turn_id) {
            self.finish_canceled(&turn_id, &assistant_id, None, slot, &sink)
                .await;
            roost_steer::clear_slot_active_assistant_id(slot);
            return TurnExecOutcome::Completed;
        }
        let switching_agent = is_switching_agent_config(meta, &turn, &cfg);
        let started_iso = self.deps.clock.now_iso_utc();
        let handover = match prepare_agent_switch_handover(
            &self.data_plane,
            &self.deps.machine_id.0,
            workspace_id,
            session_id,
            is_roost,
            meta,
            &cfg,
            &turn_id,
            &started_iso,
            switching_agent,
        )
        .await
        {
            Ok(plan) => plan,
            Err(err) => {
                let reason = format!(
                    "Failed to read session history for the agent switch ({}).",
                    err.code().as_str()
                );
                self.finish_simple_failure(&turn_id, &assistant_id, &reason, slot, &sink)
                    .await;
                return TurnExecOutcome::Completed;
            }
        };

        let mcp_turn_context =
            self.build_mcp_turn_context(workspace_encrypted, meta, &turn, turn_verified);
        let mut external_mcp = resolve_external_mcp_for_turn_with_leases(
            Some(Arc::clone(&self.data_plane)),
            workspace_id,
            &SessionId(session_id.to_owned()),
            turn.mcp_server_ids.clone(),
            mcp_turn_context,
        )
        .await;
        let resolve_plugin_mcp = self.plugin_mcp_resolve.read().clone();
        if let Some(resolve_plugin_mcp) = resolve_plugin_mcp {
            let daemon_account_id = self
                .deps
                .backend
                .as_ref()
                .and_then(|b| b.control_plane().cached_authenticated_user_id())
                .map(|u| u.0);
            let plugin_req = crate::plugin_mcp::PluginMcpTurnBindingRequest {
                workspace_id: workspace_id.clone(),
                machine_id: self.deps.machine_id.0.clone(),
                session_id: session_id.to_owned(),
                daemon_account_id,
                requester_user_id: turn
                    .user_id
                    .clone()
                    .unwrap_or_else(|| "local-host".to_string()),
                project_id: meta_fields.as_ref().and_then(|m| {
                    let proj = m.get("project")?;
                    if proj.get("kind").and_then(Value::as_str) == Some("local") {
                        proj.get("localProjectId")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                    } else {
                        None
                    }
                }),
                agent_role_id: meta_fields
                    .as_ref()
                    .and_then(|m| m.get("agentRoleId").and_then(Value::as_str))
                    .map(ToOwned::to_owned),
                mcp_server_ids: turn.mcp_server_ids.clone(),
                turn_id: assistant_id.clone(),
                source_turn_id: turn_id.clone(),
                is_child_session: meta_fields
                    .as_ref()
                    .and_then(|m| m.get("parentSessionId").and_then(Value::as_str))
                    .is_some(),
            };
            let plugin_mounts = tokio::task::spawn_blocking(move || resolve_plugin_mcp(plugin_req))
                .await
                .map_err(|err| {
                    lody_ports::PortError::new(
                        lody_ports::PortErrorKind::Internal,
                        format!("Plugin MCP binding task failed: {err}"),
                    )
                })
                .and_then(|r| r);
            match plugin_mounts {
                Ok(mounts) => external_mcp.mounts.extend(mounts),
                Err(err) => {
                    self.finish_simple_failure(&turn_id, &assistant_id, &err.message, slot, &sink)
                        .await;
                    roost_steer::clear_slot_active_assistant_id(slot);
                    return TurnExecOutcome::Completed;
                }
            }
        }
        let mut mcp_selection_digest = external_mcp_digest(&external_mcp.mounts);
        if let Err(err) = crate::memory_providers::apply_turn_memory_binding(
            raw_turn_input_cfg.as_ref(),
            &mut cfg.env,
            &mut mcp_selection_digest,
        ) {
            self.finish_simple_failure(&turn_id, &assistant_id, err.message(), slot, &sink)
                .await;
            roost_steer::clear_slot_active_assistant_id(slot);
            return TurnExecOutcome::Completed;
        }

        let invocation = FrozenTurnInvocation {
            turn_id: turn_id.clone(),
            requester_user_id: turn
                .user_id
                .clone()
                .unwrap_or_else(|| "local-host".to_string()),
            source: TurnSourceKind::Human,
            from_inbox: turn_id.starts_with("queued-") || turn_id.starts_with("inbox-"),
            adapter_id: fingerprint.clone(),
            mcp_selection_digest: mcp_selection_digest.clone(),
            prompt_text: turn.prompt.clone(),
            signed_intent_verified: true,
        };

        let turn_span = session_turn_span(&workspace_id.0, session_id, &turn_id);
        turn_span.in_scope(|| {
            emit_parity_event(&ParityTraceEvent::TurnAdmitted {
                workspace_id: workspace_id.0.clone(),
                session_id: session_id.to_string(),
                turn_id: turn_id.clone(),
            });
        });

        let fresh_meta = match dp_read_session_meta_entry(
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
        )
        .await
        {
            Ok(Some(meta)) => {
                if meta.machine_id != self.deps.machine_id.0 || meta.is_deleted {
                    self.release_foreign_session(workspace_id, session_id).await;
                    roost_steer::clear_slot_active_assistant_id(slot);
                    return TurnExecOutcome::Completed;
                }
                if meta.is_archived {
                    self.archive_session(workspace_id, session_id).await;
                    roost_steer::clear_slot_active_assistant_id(slot);
                    return TurnExecOutcome::Completed;
                }
                meta
            }
            Ok(None) => {
                log_turn_warn(
                    &workspace_id.0,
                    session_id,
                    &turn_id,
                    None,
                    "fresh_meta_missing",
                    "",
                );
                roost_steer::clear_slot_active_assistant_id(slot);
                return TurnExecOutcome::Completed;
            }
            Err(err) => {
                log_turn_warn(
                    &workspace_id.0,
                    session_id,
                    &turn_id,
                    None,
                    "fresh_meta_read_failed",
                    &err.to_string(),
                );
                roost_steer::clear_slot_active_assistant_id(slot);
                return TurnExecOutcome::PendingEvidence;
            }
        };
        if slot.lock().ownership_lost
            || slot.lock().state.is_archived()
            || self.shutdown_token.is_cancelled()
        {
            roost_steer::clear_slot_active_assistant_id(slot);
            return TurnExecOutcome::Completed;
        }
        if fresh_meta.last_handled_user_msg_id.as_deref() == Some(turn_id.as_str()) {
            roost_steer::clear_slot_active_assistant_id(slot);
            return TurnExecOutcome::Completed;
        }
        if self
            .check_fresh_meta_pre_submit_cancel(
                workspace_id,
                session_id,
                &fresh_meta,
                &turn_id,
                slot,
            )
            .await
            || self.is_turn_canceled_before_submit(workspace_id, session_id, slot, &turn_id)
        {
            self.finish_canceled(&turn_id, &assistant_id, None, slot, &sink)
                .await;
            roost_steer::clear_slot_active_assistant_id(slot);
            return TurnExecOutcome::Completed;
        }

        let owned = turn.status == lody_ports::input_queue::OWNED_INPUT_READY
            || raw_turn_entry
                .as_ref()
                .is_some_and(|e| e["queueRevisionId"].is_string());
        if owned {
            let admitted = !workspace_encrypted
                && fresh_meta.owner_user_id.as_deref().is_some_and(|user| {
                    self.queue_step(
                        workspace_id,
                        session_id,
                        user,
                        lody_ports::input_queue::QueueStep::Submit {
                            turn: &turn,
                            execution_id: &assistant_id,
                        },
                    )
                    .is_ok_and(|progress| progress.changed)
                });
            if admitted {
                turn.status = lody_ports::input_queue::OWNED_INPUT_READY.into();
                slot.lock().input_owner = fresh_meta
                    .owner_user_id
                    .as_ref()
                    .map(|user| (assistant_id.clone(), user.clone()));
            } else {
                // The claim may have committed even when its ACK failed. A new
                // drain must read the owner's evidence before deciding again.
                roost_steer::clear_slot_active_assistant_id(slot);
                return TurnExecOutcome::PendingEvidence;
            }
        }
        let started_ms = self.deps.clock.now_epoch_ms().as_u64();
        let model_info = turn.model_id.as_ref().map(|m| {
            json!({
                "modelId": m,
                "name": m,
            })
        });
        if !workspace_encrypted
            && raw_turn_entry
                .as_ref()
                .is_none_or(crate::loro_cancel::is_human_history_entry)
        {
            slot.lock().in_flight_human_requester = turn
                .user_id
                .as_ref()
                .or(meta.owner_user_id.as_ref())
                .cloned()
                .map(lody_ports::UserId);
        }
        let sink = sink.for_streaming_turn(workspace_encrypted);
        let mark_detail = format!("owned={owned} is_roost={is_roost}");
        log_turn_step(
            &workspace_id.0,
            session_id,
            &turn_id,
            None,
            "mark_turn_processing_start",
            Some(&mark_detail),
        );
        if sink
            .mark_turn_processing_checked(
                &turn_id,
                &assistant_id,
                started_ms,
                &started_iso,
                model_info,
                owned,
            )
            .await
        {
            drop(self.step_slot(
                slot,
                session_id,
                KernelEvent::UserTurnBecameDurable {
                    turn_id: turn_id.clone(),
                },
                "user_turn_durable",
            ));
        }
        log_turn_step(
            &workspace_id.0,
            session_id,
            &turn_id,
            None,
            "mark_turn_processing_done",
            None,
        );

        let turn_input_cfg =
            crate::invocation_context::sanitize_loro_turn_input_config_with_provenance(
                &turn,
                raw_turn_input_cfg.as_ref(),
                meta_fields.as_ref(),
            );
        crate::invocation_context::record_turn_input_config(
            &mut slot.lock().turn_input_configs,
            &turn_id,
            turn_input_cfg,
        );

        let actions = VecDeque::from(self.step_slot(
            slot,
            session_id,
            KernelEvent::SubmitInput { invocation },
            "submit_input",
        ));

        self.notifications.note_turn_started(
            workspace_id,
            session_id,
            turn.user_id.as_deref().unwrap_or(""),
        );

        let identity = lody_env::AgentSessionIdentity {
            session_id: session_id.to_owned(),
            parent_session_id: meta.parent_session_id.clone(),
            opened_by_session_id: meta_fields
                .as_ref()
                .and_then(|fields| fields.get("openedBySessionId")?.as_str())
                .map(str::to_owned),
            agent_role_id: agent_role_id_for_provider,
        };
        // Goal-control turns deliberately carry no run configuration so resuming
        // preserves the session's active model/mode/permission instead of
        // resetting them to Provider defaults.
        let runtime_turn = if self.goal_prompt_controls.lock().contains_key(&turn_id) {
            turn.clone()
        } else {
            crate::session_history_sink::apply_provider_session_defaults_to_turn(
                &turn,
                session_defaults.as_ref(),
            )
        };
        self.execute_turn_inner(
            workspace_id,
            identity,
            meta,
            &runtime_turn,
            &turn_id,
            &assistant_id,
            &cfg,
            managed_profile.as_ref(),
            switching_agent,
            handover.as_ref(),
            &cwd,
            &fingerprint,
            &external_mcp.mounts,
            &external_mcp.relay_leases,
            &mcp_selection_digest,
            &gitlab_config_entries,
            workspace_encrypted,
            slot,
            &sink,
            actions,
        )
        .await;

        self.ensure_turn_settled_on_exit(
            workspace_id,
            session_id,
            &assistant_id,
            Some(cwd),
            slot,
            &sink,
        )
        .await;
        roost_steer::clear_slot_active_assistant_id(slot);
        TurnExecOutcome::Completed
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_turn_inner(
        &self,
        workspace_id: &WorkspaceId,
        identity: lody_env::AgentSessionIdentity,
        meta: &LoroMetaSessionInfo,
        turn: &LoroPendingUserTurn,
        turn_id: &str,
        assistant_id: &str,
        cfg: &AgentConfigRecord,
        managed_profile: Option<&crate::managed_profile::ResolvedManagedProfile>,
        switching_agent: bool,
        handover: Option<&AgentSwitchHandoverPlan>,
        cwd: &Path,
        fingerprint: &str,
        external_mcp_mounts: &[McpServerMount],
        mcp_relay_leases: &[Arc<dyn std::any::Any + Send + Sync>],
        mcp_selection_digest: &str,
        gitlab_config_entries: &[(String, String)],
        workspace_encrypted: bool,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        mut actions: VecDeque<KernelAction>,
    ) {
        let session_id = identity.session_id.as_str();
        let ws_id = workspace_id.0.as_str();
        let step_dbg = |step, g, detail: Option<&str>| {
            log_turn_step(ws_id, session_id, turn_id, g, step, detail)
        };
        let step_warn = |step, tid: &str, g, detail: &str| {
            log_turn_warn(ws_id, session_id, tid, g, step, detail)
        };
        let git_identity_patch = crate::git_identity::resolve_session_git_identity_patch(
            &self.git_identity_cache,
            &self.deps.clock,
            &self.data_plane,
            self.deps.backend.as_ref(),
            self.data_dir.as_deref(),
            workspace_id,
            turn.user_id.as_deref().or(meta.owner_user_id.as_deref()),
            workspace_encrypted,
            Some(cwd),
        )
        .await;
        self.git_identity_cache
            .record_session_patch(session_id, git_identity_patch.clone());
        let mut active_resume_handover: Option<ResumeHandoverPlan> = None;
        'turn_exec: loop {
            let mut active_gen: Option<Generation> = None;
            let mut active_events_rx: Option<
                Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<TaggedAcpEvent>>>,
            > = None;
            let mut prepared_ready = false;

            while let Some(action) = actions.pop_front() {
                match execute_or_classify_loro_action(
                    sink,
                    &self.deps.clock,
                    Some(assistant_id),
                    false,
                    action,
                )
                .await
                {
                    LoroActionStep::PrepareNewAgent { generation } => {
                        active_gen = Some(generation);
                        self.drop_warm_agent(slot).await;
                        if self.shutdown_token.is_cancelled() {
                            return;
                        }
                        if let Some(block_reason) = self
                            .evict_for_memory_pressure_before_spawn(session_id)
                            .await
                        {
                            step_warn(
                                "memory_pressure_blocked",
                                turn_id,
                                Some(generation.0),
                                &block_reason,
                            );
                            actions.extend(self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::AgentPrepareFailed {
                                    generation,
                                    code: block_reason,
                                },
                                "agent_prepare_failed",
                            ));
                            continue;
                        }
                        let history_sync_timeout = *self.history_sync_timeout.read();
                        let degraded_retry_delay = *self.degraded_retry_delay.read();
                        let push_sink = self.push_sink.read().clone();
                        let github_cred_launch = self
                            .prepare_github_cred_launch(
                                workspace_id,
                                session_id,
                                meta,
                                turn.user_id.as_deref(),
                            )
                            .await;
                        let Some(spawn_res) =
                            run_cancellable_prepare_agent_spawn(PrepareAgentSpawnArgs {
                                deps: Arc::clone(&self.deps),
                                data_plane: Arc::clone(&self.data_plane),
                                mcp_endpoint: Arc::clone(&self.mcp_endpoint),
                                mcp_stdio_mount_builder: self.mcp_stdio_mount_builder.clone(),
                                warm_agent_seq: Arc::clone(&self.warm_agent_seq),
                                shutdown_token: self.shutdown_token.clone(),
                                history_sync_timeout,
                                degraded_retry_delay,
                                workspace_id: workspace_id.clone(),
                                identity: identity.clone(),
                                cfg: cfg.clone(),
                                managed_profile: managed_profile.cloned(),
                                meta: meta.clone(),
                                turn_id: turn_id.to_string(),
                                switching_agent,
                                cwd: cwd.to_path_buf(),
                                fingerprint: fingerprint.to_string(),
                                external_mcp_mounts: external_mcp_mounts.to_vec(),
                                mcp_relay_leases: mcp_relay_leases.to_vec(),
                                mcp_selection_digest: mcp_selection_digest.to_owned(),
                                gitlab_config_entries: gitlab_config_entries.to_vec(),
                                git_identity_patch: git_identity_patch.clone(),
                                github_cred_launch,
                                session_config:
                                    crate::session_history_sink::session_startup_config_from_turn(
                                        turn,
                                    ),
                                generation,
                                slot: Arc::clone(slot),
                                sink: sink.clone(),
                                push_sink,
                            })
                            .await
                        else {
                            let detail = format!(
                                "turn_cancel={} shutdown={}",
                                slot.lock().turn_cancel.is_cancelled(),
                                self.shutdown_token.is_cancelled()
                            );
                            step_warn(
                                "prepare_agent_cancelled",
                                turn_id,
                                Some(generation.0),
                                &detail,
                            );
                            return;
                        };
                        match spawn_res {
                            Ok(outcome) => {
                                let still_preparing = matches!(
                                    &slot.lock().state.phase,
                                    SessionPhase::Preparing { generation: g, .. } if *g == generation
                                );
                                if !still_preparing {
                                    let detail =
                                        format!("phase={}", slot.lock().state.phase.name());
                                    step_warn(
                                        "prepare_agent_not_still_preparing",
                                        turn_id,
                                        Some(generation.0),
                                        &detail,
                                    );
                                    self.drop_warm_agent(slot).await;
                                } else {
                                    step_dbg("prepare_agent_ok", Some(generation.0), None);
                                    active_resume_handover = outcome.resume_handover;
                                    active_events_rx =
                                        slot.lock().warm.as_ref().map(|w| Arc::clone(&w.events_rx));
                                    actions.extend(self.step_slot(
                                        slot,
                                        session_id,
                                        KernelEvent::AgentPrepared {
                                            generation,
                                            agent: outcome.handle,
                                        },
                                        "agent_prepared",
                                    ));
                                }
                            }
                            Err(err) => {
                                step_warn(
                                    "prepare_agent_failed",
                                    turn_id,
                                    Some(generation.0),
                                    &err.to_string(),
                                );
                                actions.extend(self.step_slot(
                                    slot,
                                    session_id,
                                    KernelEvent::AgentPrepareFailed {
                                        generation,
                                        code: format!("Failed to start ACP agent: {err}"),
                                    },
                                    "agent_prepare_failed",
                                ));
                            }
                        }
                    }
                    LoroActionStep::ReuseWarmAgent { generation } => {
                        active_gen = Some(generation);
                        let warm_info = {
                            let guard = slot.lock();
                            let owner_uid = if guard.state.default_requester_user_id.is_empty() {
                                turn.user_id
                                    .clone()
                                    .unwrap_or_else(|| "local-host".to_string())
                            } else {
                                guard.state.default_requester_user_id.clone()
                            };
                            guard.warm.as_ref().filter(|w| w.is_reusable()).map(|w| {
                                w.active_generation.store(generation.0, Ordering::SeqCst);
                                (
                                    WarmAgentHandle {
                                        agent_instance_id: w.instance_id.clone(),
                                        adapter_id: w.fingerprint.clone(),
                                        mcp_selection_digest: w.mcp_selection_digest.clone(),
                                        owner_user_id: owner_uid,
                                        advertises_session_activity: w
                                            .port
                                            .advertises_session_activity(),
                                        reuse_policy: w.reuse_policy,
                                    },
                                    Arc::clone(&w.events_rx),
                                )
                            })
                        };
                        if let Some((handle, rx)) = warm_info {
                            active_events_rx = Some(rx);
                            actions.extend(self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::AgentPrepared {
                                    generation,
                                    agent: handle,
                                },
                                "agent_reused",
                            ));
                        } else {
                            self.drop_warm_agent(slot).await;
                            actions.extend(self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::AgentDisconnectedBeforeEvents { generation },
                                "missing_warm_agent",
                            ));
                        }
                    }
                    LoroActionStep::RetireAgent { agent_instance_id } => {
                        self.retire_warm_agent(slot, Some(&agent_instance_id)).await;
                    }
                    LoroActionStep::DetachAgentBackgroundCleanup { agent_instance_id } => {
                        self.detach_warm_agent_background(slot, &agent_instance_id);
                    }
                    LoroActionStep::PublishRunningPresence { reason } => {
                        let detail = format!("reason={reason:?}");
                        step_dbg("publish_running_presence_start", None, Some(&detail));
                        let switched = switching_agent.then_some(cfg);
                        publish_running_presence_for_slot(
                            sink,
                            &self.deps.clock,
                            slot,
                            reason,
                            switched,
                        )
                        .await;
                        if switching_agent {
                            commit_agent_switch_notice(sink, turn_id, handover).await;
                        } else if let Some(resume_plan) = active_resume_handover.as_ref() {
                            commit_resume_handover_notice(sink, turn_id, Some(resume_plan)).await;
                        }
                        step_dbg("publish_running_presence_done", None, None);
                    }
                    LoroActionStep::StartAgentPrompt { generation } => {
                        let (ownership_lost, is_archived, shutdown) = {
                            let guard = slot.lock();
                            (
                                guard.ownership_lost,
                                guard.state.is_archived(),
                                self.shutdown_token.is_cancelled(),
                            )
                        };
                        if ownership_lost || is_archived || shutdown {
                            let detail = format!(
                                "ownership_lost={ownership_lost} is_archived={is_archived} shutdown={shutdown}"
                            );
                            step_warn(
                                "start_agent_prompt_aborted",
                                turn_id,
                                Some(generation.0),
                                &detail,
                            );
                            self.drop_warm_agent(slot).await;
                            return;
                        }
                        step_dbg(
                            "start_agent_prompt_lookup_meta_start",
                            Some(generation.0),
                            None,
                        );
                        let fresh_meta = self
                            .lookup_owned_session_meta(workspace_id, session_id)
                            .await;
                        let meta_detail = format!("meta_found={}", fresh_meta.is_some());
                        step_dbg(
                            "start_agent_prompt_lookup_meta_done",
                            Some(generation.0),
                            Some(&meta_detail),
                        );
                        let current_owner = fresh_meta
                            .as_ref()
                            .and_then(|m| m.owner_user_id.as_deref())
                            .or(meta.owner_user_id.as_deref())
                            .or(turn.user_id.as_deref());
                        let cred_err = slot.lock().warm.as_ref().and_then(|w| {
                            crate::git_credential_broker::validate_warm_credentials(
                                w.credential_owner_user_id.as_deref(),
                                w.github_credential_lease.as_deref(),
                                session_id,
                                &self.deps.machine_id.0,
                                current_owner,
                            )
                            .err()
                        });
                        if let Some(err) = cred_err {
                            self.drop_warm_agent(slot).await;
                            actions.extend(self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::AgentCrashed {
                                    generation,
                                    code: err.code().to_string(),
                                },
                                err.code(),
                            ));
                            continue;
                        }
                        let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
                        let Some(port) = port_opt else {
                            actions.extend(self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::AgentCrashed {
                                    generation,
                                    code: "warm ACP port missing before prompt".to_string(),
                                },
                                "missing_port",
                            ));
                            continue;
                        };
                        let active_replay = handover
                            .and_then(|h| h.replay_prompt_text.as_deref())
                            .or_else(|| {
                                active_resume_handover
                                    .as_ref()
                                    .map(|r| r.replay_prompt_text.as_str())
                            });
                        let goal_control = self.take_goal_prompt_control(&turn.turn_id);
                        if (handover.is_some() || goal_control.is_some())
                            && let SessionPhase::Running(r) = &mut slot.lock().state.phase
                            && r.generation == generation
                        {
                            r.single_submission_only = true;
                        }
                        let e2ee_ctrl = self.local_e2ee_control.read().clone();
                        step_dbg("materialize_turn_start", Some(generation.0), None);
                        let materialized = crate::attachments::materialize_turn_async(
                            self.deps.clone(),
                            self.attachments.clone(),
                            e2ee_ctrl,
                            workspace_id,
                            session_id,
                            cwd,
                            turn,
                            workspace_encrypted,
                        )
                        .await;
                        let effective_turn = &materialized.turn;
                        let trust_port = self
                            .e2ee_gateway
                            .as_ref()
                            .and_then(std::sync::Weak::upgrade)
                            .map(|gateway| gateway.trust_port());
                        // A local workspace has only its owner's messages to label.
                        let prompt_owner_id: Option<String> = self
                            .deps
                            .backend
                            .as_ref()
                            .filter(|_| !lody_ports::is_local_workspace_id(&workspace_id.0))
                            .and_then(|b| b.control_plane().cached_authenticated_user_id())
                            .map(|u| u.0);
                        step_dbg("resolve_decorations_start", Some(generation.0), None);
                        let decorations = crate::prompt_provenance::resolve_turn_prompt_decorations(
                            &sink.data_plane,
                            &self.deps.engine,
                            &self.human_speakers,
                            trust_port.as_ref(),
                            workspace_id,
                            session_id,
                            &effective_turn.turn_id,
                            &self.deps.machine_id.0,
                            prompt_owner_id.as_deref(),
                            workspace_encrypted,
                        );
                        step_dbg("resolve_decorations_done", Some(generation.0), None);
                        match dispatch_loro_prompt_to_port(
                            port,
                            &self.attachments,
                            sink,
                            meta,
                            effective_turn,
                            &materialized.trusted_local_paths,
                            slot,
                            generation,
                            workspace_encrypted,
                            active_replay,
                            goal_control.as_ref(),
                            &decorations,
                            (turn.status == lody_ports::input_queue::OWNED_INPUT_READY).then(
                                || {
                                    self.input_call_guard(
                                        workspace_id,
                                        session_id,
                                        slot,
                                        turn_id,
                                        None,
                                    )
                                },
                            ),
                        )
                        .await
                        {
                            DispatchPromptOutcome::Started => {
                                prepared_ready = true;
                            }
                            DispatchPromptOutcome::Withheld => {
                                step_warn(
                                    "dispatch_prompt_withheld",
                                    turn_id,
                                    Some(generation.0),
                                    "",
                                );
                                // Retire this handle, retaining the durable input and
                                // independent RPC offers. Only the owner may reconcile.
                                slot.lock().ownership_lost = true;
                                self.drop_warm_agent(slot).await;
                                return;
                            }
                            DispatchPromptOutcome::RetryPreEvent(stage, events) => {
                                for ke in events {
                                    actions.extend(self.step_slot(slot, session_id, ke, stage));
                                }
                            }
                            DispatchPromptOutcome::FailedDropWarm(stage, events) => {
                                self.drop_warm_agent(slot).await;
                                for ke in events {
                                    actions.extend(self.step_slot(slot, session_id, ke, stage));
                                }
                            }
                            DispatchPromptOutcome::FailedKeepWarm(stage, events) => {
                                for ke in events {
                                    actions.extend(self.step_slot(slot, session_id, ke, stage));
                                }
                            }
                        }
                    }
                    LoroActionStep::BeginSettling {
                        turn_id: settle_tid,
                        generation,
                        reason,
                        outcome,
                        finalization_ctx,
                    } => {
                        let err_text = match &reason {
                            TurnTerminalReason::AgentFailed { code } => Some(code.clone()),
                            _ => None,
                        };
                        self.run_settling(
                            workspace_id,
                            session_id,
                            &settle_tid,
                            assistant_id,
                            generation,
                            reason,
                            outcome,
                            finalization_ctx,
                            err_text,
                            Some(cwd.to_path_buf()),
                            slot,
                            sink,
                            true,
                        )
                        .await;
                        return;
                    }
                    LoroActionStep::FinalizeTurn {
                        turn_id: tid,
                        reason,
                        outcome,
                    } => {
                        let detail = format!("reason={reason:?} outcome={outcome:?}");
                        step_warn("finalize_turn_before_start", &tid, None, &detail);
                        self.finalize_turn_step(
                            &tid,
                            assistant_id,
                            &reason,
                            outcome,
                            "Turn failed before start",
                            slot,
                            sink,
                        )
                        .await;
                        emit_parity_event(&ParityTraceEvent::TurnFinished {
                            workspace_id: workspace_id.0.clone(),
                            session_id: session_id.to_string(),
                            turn_id: tid,
                            outcome: format!("{outcome:?}").to_lowercase(),
                        });
                        return;
                    }
                    LoroActionStep::Done
                    | LoroActionStep::AppendAssistantOutput { .. }
                    | LoroActionStep::AppendAssistantThought { .. }
                    | LoroActionStep::PublishPermissionPrompt
                    | LoroActionStep::ForwardPermissionReply { .. }
                    | LoroActionStep::CancelPendingPermission { .. }
                    | LoroActionStep::SendAgentSteer { .. }
                    | LoroActionStep::SteerRejected { .. }
                    | LoroActionStep::InterruptAgent => {}
                }
            }

            if !prepared_ready {
                let detail = format!("phase={}", slot.lock().state.phase.name());
                step_warn(
                    "turn_exec_not_prepared_ready",
                    turn_id,
                    active_gen.map(|g| g.0),
                    &detail,
                );
                return;
            }
            let Some(generation) = active_gen else {
                return;
            };
            let Some(events_rx_arc) = active_events_rx else {
                return;
            };

            let mut text_buf = String::new();
            let mut thought_buf = String::new();
            let mut image_gen = crate::codex_image_gen::TurnImageGenState::new();
            let image_gen_ctx = crate::codex_image_gen::ImageGenUploadContext {
                deps: Arc::clone(&self.deps),
                data_plane: Arc::clone(&self.data_plane),
                attachments: Arc::clone(&self.attachments),
                local_e2ee_control: Arc::clone(&self.local_e2ee_control),
                push_sink: Arc::clone(&self.push_sink),
                roost_mutated: Arc::clone(&self.roost_mutated),
                workspace_id: workspace_id.clone(),
                session_id: session_id.to_string(),
                workspace_encrypted,
                is_roost: slot.lock().is_roost,
                host_workdir: Some(cwd.to_path_buf()),
            };
            let mut flush_ticker = tokio::time::interval(STREAM_FLUSH_INTERVAL);
            flush_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            let cancel_wake = slot.lock().drain_wake.clone();
            let shutdown_token = self.shutdown_token.clone();

            let mut ev_rx = events_rx_arc.lock().await;
            let loop_exit = loop {
                if shutdown_token.is_cancelled() {
                    break LoroTurnLoopExit::Shutdown;
                }
                if slot.lock().ownership_lost || slot.lock().state.is_archived() {
                    break LoroTurnLoopExit::Archived;
                }
                if let SessionPhase::Settling {
                    invocation,
                    generation: s_gen,
                    reason,
                    outcome,
                    finalization_ctx,
                    ..
                } = &slot.lock().state.phase
                {
                    break LoroTurnLoopExit::Settling {
                        turn_id: invocation.turn_id.clone(),
                        generation: *s_gen,
                        reason: reason.clone(),
                        outcome: *outcome,
                        finalization_ctx: finalization_ctx.clone(),
                        acp_already_ended: false,
                    };
                }

                let cancel_drain_deadline_ms = {
                    let mut guard = slot.lock();
                    let now_mono = self.deps.clock.now_monotonic_ms().as_u64();
                    guard.arm_cancel_drain_deadline(now_mono, self.cancel_drain_timeout)
                };

                let next_perm_wait = {
                    let guard = slot.lock();
                    guard.state.earliest_permission_deadline_ms().map(|dl| {
                        let now = self.deps.clock.now_epoch_ms().as_u64();
                        Duration::from_millis(dl.saturating_sub(now))
                    })
                };
                let next_cancel_wait = cancel_drain_deadline_ms.map(|dl| {
                    let now_mono = self.deps.clock.now_monotonic_ms().as_u64();
                    Duration::from_millis(dl.saturating_sub(now_mono))
                });
                let next_wait = match (next_perm_wait, next_cancel_wait) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (Some(a), None) => Some(a),
                    (None, Some(b)) => Some(b),
                    (None, None) => None,
                };

                let sleep_fut = async {
                    match next_wait {
                        Some(d) => tokio::time::sleep(d).await,
                        None => std::future::pending::<()>().await,
                    }
                };
                tokio::pin!(sleep_fut);

                tokio::select! {
                    biased;
                    _ = shutdown_token.cancelled() => {
                        break LoroTurnLoopExit::Shutdown;
                    }
                    _ = flush_ticker.tick() => {
                        self.flush_text_thought(sink, turn_id, assistant_id, &mut thought_buf, &mut text_buf).await;
                        self.flush_subagent_batch(workspace_id, session_id);
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        if let Some(snapshot) = self.usage.take_due_context_window(workspace_id, session_id, now_ms) {
                            let usage = Arc::clone(&self.usage);
                            let dp = Arc::clone(&self.data_plane);
                            let ps = Arc::clone(&self.push_sink);
                            let ws = workspace_id.clone();
                            let sid = session_id.to_owned();
                            tokio::task::spawn_blocking(move || {
                                usage.persist_context_window_usage(&dp, &ps, &ws, &sid, &snapshot);
                            });
                        }
                    }
                    _ = cancel_wake.notified() => {}
                    _ = &mut sleep_fut => {
                        let now_mono = self.deps.clock.now_monotonic_ms().as_u64();
                        if let Some(dl) = cancel_drain_deadline_ms
                            && now_mono >= dl
                        {
                            self.flush_text_thought(sink, turn_id, assistant_id, &mut thought_buf, &mut text_buf).await;
                            let actions = self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::CancelDrainTimedOut { generation },
                                "cancel_drain_timeout",
                            );
                            let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
                            if let Some(exit) = self
                                .apply_running_actions_checking_exit(
                                    workspace_id,
                                    session_id,
                                    assistant_id,
                                    slot,
                                    sink,
                                    port_opt.as_ref(),
                                    actions,
                                    &mut text_buf,
                                    &mut thought_buf,
                                )
                                .await
                            {
                                break exit;
                            }
                            continue;
                        }
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        let actions = self.step_slot(
                            slot,
                            session_id,
                            KernelEvent::AdvanceClock { now_ms },
                            "permission_timeout_tick",
                        );
                        if !actions.is_empty() {
                            self.flush_text_thought(sink, turn_id, assistant_id, &mut thought_buf, &mut text_buf).await;
                            let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
                            for action in actions {
                                self.execute_running_action(
                                    workspace_id,
                                    session_id,
                                    assistant_id,
                                    slot,
                                    sink,
                                    port_opt.as_ref(),
                                    action,
                                    &mut text_buf,
                                    &mut thought_buf,
                                ).await;
                            }
                        }
                    }
                    maybe_ev = ev_rx.recv() => {
                        let Some((ev_gen, ev)) = maybe_ev.map(TaggedAcpEvent::into_parts) else {
                            self.flush_text_thought(sink, turn_id, assistant_id, &mut thought_buf, &mut text_buf).await;
                            self.drop_warm_agent(slot).await;
                            if slot.lock().ownership_lost || slot.lock().state.is_archived() {
                                break LoroTurnLoopExit::Archived;
                            }
                            let actions = self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::AgentCrashed {
                                    generation,
                                    code: "ACP event channel closed unexpectedly".to_string(),
                                },
                                "acp_channel_closed",
                            );
                            if let Some(exit) = self
                                .apply_running_actions_checking_exit(
                                    workspace_id,
                                    session_id,
                                    assistant_id,
                                    slot,
                                    sink,
                                    None,
                                    actions,
                                    &mut text_buf,
                                    &mut thought_buf,
                                )
                                .await
                            {
                                break exit;
                            }
                            break LoroTurnLoopExit::FailedNoRetry;
                        };

                        if ev_gen != generation && is_turn_scoped_acp_event(&ev) {
                            lody_telemetry::tracing::debug!(
                                workspace_id = %workspace_id.0,
                                session_id = session_id,
                                event_generation = ev_gen.0,
                                active_generation = generation.0,
                                "loro_runner.discard_stale_generation_acp_event"
                            );
                            continue;
                        }

                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        if self.handle_session_info_acp_event(workspace_id, session_id, &ev, now_ms)
                        {
                            continue;
                        }
                        if matches!(
                            ev,
                            lody_ports::AcpInboundEvent::ImageGenerationBegin { .. }
                                | lody_ports::AcpInboundEvent::ImageGenerationEnd { .. }
                                | lody_ports::AcpInboundEvent::InlineImageChunk { .. }
                        ) && let SessionPhase::Running(r) = &mut slot.lock().state.phase
                            && r.generation == generation
                        {
                            r.any_events_observed = true;
                        }
                        match ev {
                            lody_ports::AcpInboundEvent::ImageGenerationBegin { call_id } => {
                                image_gen.handle_begin(slot, sink, &call_id).await;
                                continue;
                            }
                            lody_ports::AcpInboundEvent::ImageGenerationEnd {
                                call_id,
                                status,
                                saved_path,
                                image,
                                ..
                            } => {
                                self.flush_text_thought(
                                    sink,
                                    turn_id,
                                    assistant_id,
                                    &mut thought_buf,
                                    &mut text_buf,
                                )
                                .await;
                                image_gen
                                    .handle_end(
                                        &image_gen_ctx,
                                        slot,
                                        sink,
                                        assistant_id,
                                        call_id,
                                        status,
                                        saved_path,
                                        image,
                                    )
                                    .await;
                                continue;
                            }
                            lody_ports::AcpInboundEvent::InlineImageChunk { image } => {
                                self.flush_text_thought(
                                    sink,
                                    turn_id,
                                    assistant_id,
                                    &mut thought_buf,
                                    &mut text_buf,
                                )
                                .await;
                                image_gen.handle_inline_image(&image_gen_ctx, assistant_id, image);
                                continue;
                            }
                            ev => {
                                let pending_events = match translate_running_acp_event(
                                    ev,
                                    slot,
                                    generation,
                                    workspace_encrypted,
                                    &workspace_id.0,
                                    session_id,
                                    now_ms,
                                ) {
                            RunningAcpEventStep::Permission {
                                request_id,
                                tool_call_id,
                                title,
                                kind,
                                options,
                                meta,
                            } => {
                                Box::pin(self.handle_inbound_permission(
                                    workspace_id,
                                    session_id,
                                    generation,
                                    turn_id,
                                    assistant_id,
                                    request_id,
                                    tool_call_id,
                                    title,
                                    kind,
                                    options,
                                    meta,
                                    slot,
                                    sink,
                                    &mut text_buf,
                                    &mut thought_buf,
                                ))
                                .await;
                                continue;
                            }
                            RunningAcpEventStep::Events {
                                flush_text,
                                flush_thought,
                                events,
                            } => {
                                let should_flush = (flush_text && !text_buf.is_empty())
                                    || (flush_thought && !thought_buf.is_empty());
                                if should_flush {
                                    self.flush_text_thought(
                                        sink,
                                        turn_id,
                                        assistant_id,
                                        &mut thought_buf,
                                        &mut text_buf,
                                    )
                                    .await;
                                }
                                events
                            }
                        };

                        let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
                        let mut exit_decision: Option<LoroTurnLoopExit> = None;
                        for ke in pending_events {
                            let stage = match &ke {
                                KernelEvent::AgentPromptFinished { .. } => "prompt_finished",
                                KernelEvent::AgentCrashed { .. } => "agent_crashed",
                                KernelEvent::AgentTurnFailed { .. } => "agent_turn_failed",
                                KernelEvent::AgentDisconnectedBeforeEvents { .. } => {
                                    "disconnected_pre_event"
                                }
                                KernelEvent::AgentNativeActivityUpdated { .. } => "native_activity",
                                _ => "acp_event",
                            };
                            let actions = self.step_slot(slot, session_id, ke, stage);
                            if let Some(exit) = self
                                .apply_running_actions_checking_exit(
                                    workspace_id,
                                    session_id,
                                    assistant_id,
                                    slot,
                                    sink,
                                    port_opt.as_ref(),
                                    actions,
                                    &mut text_buf,
                                    &mut thought_buf,
                                )
                                .await
                            {
                                exit_decision = Some(exit);
                            }
                        }
                        if let Some(exit) = exit_decision {
                            break exit;
                        }
                            }
                        }
                    }
                }
            };

            drop(ev_rx);
            self.flush_text_thought(sink, turn_id, assistant_id, &mut thought_buf, &mut text_buf)
                .await;
            image_gen.flush(slot).await;

            self.usage
                .record_active_assistant(workspace_id, session_id, assistant_id);
            self.flush_subagent_batch(workspace_id, session_id);
            let is_roost_for_usage = slot.lock().is_roost;
            self.usage
                .flush_session(
                    &self.data_plane,
                    &self.push_sink,
                    self.deps.backend.as_ref(),
                    &self.deps.clock,
                    workspace_id,
                    session_id,
                    is_roost_for_usage,
                )
                .await;
            match loop_exit {
                LoroTurnLoopExit::Shutdown | LoroTurnLoopExit::Archived => {
                    break 'turn_exec;
                }
                LoroTurnLoopExit::RetryPrepare(retry_actions) => {
                    self.drop_warm_agent(slot).await;
                    actions.extend(retry_actions);
                    continue 'turn_exec;
                }
                LoroTurnLoopExit::FailedNoRetry => {
                    self.drop_warm_agent(slot).await;
                    self.finish_simple_failure(
                        turn_id,
                        assistant_id,
                        "ACP disconnected before responding",
                        slot,
                        sink,
                    )
                    .await;
                    break 'turn_exec;
                }
                LoroTurnLoopExit::Settling {
                    turn_id: settle_tid,
                    generation: settle_gen,
                    reason,
                    outcome,
                    finalization_ctx,
                    acp_already_ended,
                } => {
                    if slot.lock().ownership_lost {
                        break 'turn_exec;
                    }
                    let err_text = match &reason {
                        TurnTerminalReason::AgentFailed { code } => Some(code.clone()),
                        _ => None,
                    };
                    self.run_settling(
                        workspace_id,
                        session_id,
                        &settle_tid,
                        assistant_id,
                        settle_gen,
                        reason,
                        outcome,
                        finalization_ctx,
                        err_text,
                        Some(cwd.to_path_buf()),
                        slot,
                        sink,
                        acp_already_ended,
                    )
                    .await;
                    self.spawn_idle_pump_if_warm(
                        workspace_id.clone(),
                        session_id.to_string(),
                        Arc::clone(slot),
                    );
                    break 'turn_exec;
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn ensure_turn_settled_on_exit(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        assistant_id: &str,
        workdir: Option<PathBuf>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
    ) {
        let settling_mutex = slot.lock().settling_mutex.clone();
        let settling_guard = settling_mutex.lock().await;

        loop {
            if slot.lock().ownership_lost {
                slot.lock().resolve_cancel_waiters();
                break;
            }
            match compute_pending_exit(slot) {
                LoroPendingExit::Done => {
                    // Closes cancel-before-AgentPrepared race where a quarantined warm agent
                    // was installed into `slot.warm` without entering `Settling.agent`, without
                    // terminating a degraded instance intentionally retained by `Idle.warm_agent`
                    // for active native background work.
                    let orphan_non_reusable_id = {
                        let guard = slot.lock();
                        let kernel_retained_id = match &guard.state.phase {
                            SessionPhase::Idle {
                                warm_agent: Some(a),
                                ..
                            } => Some(a.agent_instance_id.as_str()),
                            _ => None,
                        };
                        guard
                            .warm
                            .as_ref()
                            .filter(|w| {
                                !w.is_reusable()
                                    && kernel_retained_id != Some(w.instance_id.as_str())
                            })
                            .map(|w| w.instance_id.clone())
                    };
                    if let Some(instance_id) = orphan_non_reusable_id {
                        self.retire_warm_agent_bounded(
                            slot,
                            Some(&instance_id),
                            self.cancel_drain_timeout,
                        )
                        .await;
                    }
                    slot.lock().resolve_cancel_waiters();
                    break;
                }
                LoroPendingExit::Step(ev, stage) => {
                    let actions = self.step_slot(slot, session_id, *ev, stage);
                    let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
                    self.execute_lifecycle_actions(
                        workspace_id,
                        session_id,
                        Some(assistant_id),
                        Some(&settling_guard),
                        workdir.clone(),
                        slot,
                        sink,
                        port_opt.as_ref(),
                        actions,
                    )
                    .await;
                }
                LoroPendingExit::Settle {
                    turn_id: settle_tid,
                    generation,
                    reason,
                    outcome,
                    finalization_ctx,
                } => {
                    let err_text = match &reason {
                        TurnTerminalReason::AgentFailed { code } => Some(code.clone()),
                        _ => None,
                    };
                    self.run_settling_locked(
                        &settling_guard,
                        workspace_id,
                        session_id,
                        &settle_tid,
                        assistant_id,
                        generation,
                        reason,
                        outcome,
                        finalization_ctx,
                        err_text,
                        workdir.clone(),
                        slot,
                        sink,
                        true,
                    )
                    .await;
                }
            }
        }
    }
}

fn log_turn_step(
    ws: &str,
    sid: &str,
    tid: &str,
    generation: Option<u64>,
    step: &'static str,
    detail: Option<&str>,
) {
    lody_telemetry::tracing::debug!(
        workspace_id = ws,
        session_id = sid,
        turn_id = tid,
        generation,
        detail = detail.unwrap_or(""),
        step,
        "turn_dispatch_step"
    );
}

fn log_turn_warn(
    ws: &str,
    sid: &str,
    tid: &str,
    generation: Option<u64>,
    step: &'static str,
    detail: &str,
) {
    lody_telemetry::tracing::warn!(
        workspace_id = ws,
        session_id = sid,
        turn_id = tid,
        generation,
        detail,
        step,
        "turn_dispatch_step"
    );
}

mod running_actions;
mod settling;
