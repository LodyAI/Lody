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
    drain_loro_acp_turn, execute_or_classify_loro_action, forward_loro_permission_reply,
    is_turn_scoped_acp_event, map_idle_acp_event_to_kernel, translate_running_acp_event,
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
    McpTurnContext, McpWorkspaceTrust, external_mcp_digest, resolve_external_mcp_for_turn,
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
    LoroMetaSessionInfo, LoroPendingUserTurn, McpServerMount, PermissionDecision, PortResult,
    SessionAttachmentPort, SessionId, SessionLiveStatus, WorkspaceId, WorkspaceSecurityMode,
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

mod accessors;
mod room_sync;
mod roost_steer;
mod rpc_turns;
mod settlement;
use rpc_turns::{PreStartCanceledMap, RpcPendingTurnMap, TerminalTurnMap};
pub(crate) use settlement::{LoroTurnSettlement, TurnSettlementHook, take_settled_turn_ids};

type SteerLockMap = Arc<Mutex<BTreeMap<(String, String), Arc<tokio::sync::Mutex<()>>>>>;

#[derive(Clone)]
pub(crate) struct LoroSessionRunner {
    pub(crate) deps: Arc<DaemonDependencies>,
    pub(crate) data_plane: Arc<dyn DataPlaneSyncPort>,
    attachments: Arc<dyn SessionAttachmentPort>,
    pub(crate) push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    pub(crate) roost_mutated: Arc<RwLock<Option<RoostMutatedCallback>>>,
    settlement_hook: Arc<RwLock<Option<TurnSettlementHook>>>,
    supervisor_wake: Arc<RwLock<Option<SupervisorWakeCallback>>>,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    pub(crate) mcp_workspace_trust: Option<McpWorkspaceTrust>,
    pub(crate) local_e2ee_control: Arc<RwLock<Option<Arc<dyn crate::LocalE2eeControlPort>>>>,
    data_dir: Option<PathBuf>,
    settling_timeout: Duration,
    permission_timeout: Arc<RwLock<Duration>>,
    history_sync_timeout: Arc<RwLock<Duration>>,
    cancel_drain_timeout: Duration,
    pub(crate) slots: Arc<Mutex<SessionSlotMap>>,
    steer_locks: SteerLockMap,
    known_workspaces: Arc<Mutex<BTreeSet<String>>>,
    rpc_pending_turns: Arc<Mutex<RpcPendingTurnMap>>,
    goal_prompt_controls: Arc<Mutex<BTreeMap<String, lody_ports::AcpGoalPromptControl>>>,
    terminal_turns: Arc<Mutex<TerminalTurnMap>>,
    pre_start_canceled_turns: Arc<Mutex<PreStartCanceledMap>>,
    seen_cancel_markers: SeenCancelMarkerMap,
    startup_recovered_sessions: Arc<Mutex<BTreeSet<(String, String, String)>>>,
    meta_lifecycle: Arc<WorkspaceMetaLifecycleState>,
    local_project_delete: Arc<LocalProjectDeleteCoordinator>,
    archived_sessions: Arc<RwLock<Option<ArchiveTombstoneMap>>>,
    warm_agent_seq: Arc<AtomicU64>,
    rpc_offer_seq: Arc<AtomicU64>,
    background_tasks: Arc<Mutex<BTreeMap<u64, tokio::task::JoinHandle<()>>>>,
    next_background_task_id: Arc<AtomicU64>,
    shutdown_token: CancellationToken,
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
        permission_timeout: Duration,
        cancel_drain_timeout: Duration,
    ) -> Self {
        Self {
            deps,
            data_plane,
            attachments,
            push_sink: Arc::new(RwLock::new(None)),
            roost_mutated: Arc::new(RwLock::new(None)),
            settlement_hook: Arc::new(RwLock::new(None)),
            supervisor_wake: Arc::new(RwLock::new(None)),
            mcp_endpoint,
            mcp_stdio_mount_builder,
            mcp_workspace_trust: None,
            data_dir: None,
            settling_timeout,
            permission_timeout: Arc::new(RwLock::new(permission_timeout)),
            history_sync_timeout: Arc::new(RwLock::new(DEFAULT_HISTORY_SYNC_TIMEOUT)),
            cancel_drain_timeout,
            slots: Arc::new(Mutex::new(BTreeMap::new())),
            steer_locks: Arc::new(Mutex::new(BTreeMap::new())),
            known_workspaces: Arc::new(Mutex::new(BTreeSet::new())),
            rpc_pending_turns: Arc::new(Mutex::new(BTreeMap::new())),
            goal_prompt_controls: Arc::new(Mutex::new(BTreeMap::new())),
            terminal_turns: Arc::new(Mutex::new(BTreeMap::new())),
            pre_start_canceled_turns: Arc::new(Mutex::new(BTreeMap::new())),
            seen_cancel_markers: Arc::new(Mutex::new(BTreeMap::new())),
            startup_recovered_sessions: Arc::new(Mutex::new(BTreeSet::new())),
            meta_lifecycle: Arc::new(WorkspaceMetaLifecycleState::default()),
            local_project_delete: Arc::new(LocalProjectDeleteCoordinator::default()),
            archived_sessions: Arc::new(RwLock::new(None)),
            local_e2ee_control: Arc::new(RwLock::new(None)),
            warm_agent_seq: Arc::new(AtomicU64::new(1)),
            rpc_offer_seq: Arc::new(AtomicU64::new(0)),
            background_tasks: Arc::new(Mutex::new(BTreeMap::new())),
            next_background_task_id: Arc::new(AtomicU64::new(1)),
            shutdown_token: CancellationToken::new(),
        }
    }

    fn note_known_workspace(&self, workspace_id: &WorkspaceId) {
        if !workspace_id.0.is_empty() && workspace_id.0 != "*" {
            self.known_workspaces.lock().insert(workspace_id.0.clone());
        }
    }

    pub(crate) fn set_history_sync_timeout(&self, timeout: Duration) {
        *self.history_sync_timeout.write() = timeout;
    }

    fn wake_history_sync_slot(&self, workspace_id: &WorkspaceId, session_id: &str) {
        if let Some(slot) = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()
        {
            slot.lock()
                .history_sync_tx
                .send_modify(|seq| *seq = seq.wrapping_add(1));
        }
    }

    fn current_permission_timeout_ms(&self) -> u64 {
        u64::try_from(self.permission_timeout.read().as_millis()).unwrap_or(u64::MAX)
    }

    fn is_workspace_encrypted(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            self.deps.engine.read_workspace_security_mode(workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. })
        )
    }

    fn slot_for(&self, workspace_id: &WorkspaceId, session_id: &str) -> Arc<Mutex<SessionSlot>> {
        self.note_known_workspace(workspace_id);
        let encrypted = self.is_workspace_encrypted(workspace_id);
        let perm_ms = self.current_permission_timeout_ms();
        let mut map = self.slots.lock();
        let slot = Arc::clone(
            map.entry((workspace_id.0.clone(), session_id.to_string()))
                .or_insert_with(|| {
                    Arc::new(Mutex::new(SessionSlot::new(session_id, encrypted, perm_ms)))
                }),
        );
        {
            let mut guard = slot.lock();
            guard.state.workspace_encrypted = encrypted;
            guard.state.permission_timeout_ms = perm_ms;
        }
        slot
    }

    fn existing_targets(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Vec<(WorkspaceId, Arc<Mutex<SessionSlot>>)> {
        let map = self.slots.lock();
        if workspace_id.0 == "*" || workspace_id.0.is_empty() {
            map.iter()
                .filter(|((_, sid), _)| sid == session_id)
                .map(|((ws, _), s)| (WorkspaceId(ws.clone()), Arc::clone(s)))
                .collect()
        } else {
            map.get(&(workspace_id.0.clone(), session_id.to_string()))
                .map(|s| vec![(workspace_id.clone(), Arc::clone(s))])
                .unwrap_or_default()
        }
    }

    fn history_sink_for(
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
        let phase_before = guard.state.phase.name();
        let turn_id_before = active_turn_id(&guard.state).map(ToOwned::to_owned);
        let (_, actions) = step(&mut guard.state, event);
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
        actions
    }

    fn notify_room(&self, workspace_id: &str, room: DataPlaneRoom) {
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
        let runner = self.clone();
        let ws = workspace_id.clone();
        let room_owned = room.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            self.spawn_tracked_task(&handle, async move {
                runner.handle_room_changed(ws, room_owned).await;
            });
        }
    }

    pub(crate) async fn cancel_session_targeted(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: Option<&str>,
        subagent_task_id: Option<&str>,
        cancel_id: Option<&str>,
        pause_inbox: bool,
    ) -> PortResult<CancelOutcome> {
        if let Some(task_id) = subagent_task_id {
            let port = find_active_subagent_port(
                self.existing_targets(workspace_id, session_id),
                target_turn_id,
            )?;
            return execute_subagent_cancel(port, task_id.to_string()).await;
        }
        let marker = normalize_cancel_id_marker(cancel_id);
        Ok(self
            .apply_cancel_event_targeted(
                workspace_id,
                session_id,
                target_turn_id,
                pause_inbox,
                marker,
                true,
            )
            .await)
    }

    async fn apply_cancel_event_targeted(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        target_turn_id: Option<&str>,
        pause_inbox: bool,
        marker: Option<String>,
        wait_for_release: bool,
    ) -> CancelOutcome {
        if let Some(m) = marker.as_deref()
            && is_cancel_marker_seen(&self.seen_cancel_markers, session_id, m)
        {
            return CancelOutcome::default();
        }
        let targets = self.existing_targets(workspace_id, session_id);
        if targets.is_empty() {
            return self
                .handle_empty_targets_targeted_cancel(
                    workspace_id,
                    session_id,
                    target_turn_id,
                    pause_inbox,
                    marker.as_deref(),
                )
                .await;
        }
        let mut any_applied = false;
        let mut paused_workspaces = Vec::new();
        let mut waiters = Vec::new();
        for (ws, slot) in targets {
            let step_res = {
                let mut guard = slot.lock();
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                let ctx = SlotCancelCtx {
                    ws: &ws,
                    session_id,
                    target_turn_id,
                    pause_inbox,
                    marker: marker.as_deref(),
                    now_ms,
                };
                let precheck = precheck_slot_cancel(
                    &mut guard,
                    &self.seen_cancel_markers,
                    &ctx,
                    wait_for_release,
                    &mut any_applied,
                    &mut paused_workspaces,
                );
                let was_cancelling = match precheck {
                    SlotCancelPrecheck::Skip | SlotCancelPrecheck::IdleMatchedPause => continue,
                    SlotCancelPrecheck::InFlightPreSubmit { waiter } => {
                        guard.drain_wake.notify_one();
                        if let Some(rx) = waiter {
                            waiters.push(rx);
                        }
                        continue;
                    }
                    SlotCancelPrecheck::Proceed { was_cancelling } => was_cancelling,
                };
                let started_mono = self.deps.clock.now_monotonic_ms().as_u64();
                let phase_before = guard.state.phase.name();
                let turn_before = active_turn_id(&guard.state).map(ToOwned::to_owned);
                guard.state.last_observed_clock_ms = now_ms;
                let (_, actions) = step(
                    &mut guard.state,
                    KernelEvent::CancelRequested {
                        target_turn_id: target_turn_id.map(ToOwned::to_owned),
                        pause_inbox,
                        marker: marker.clone(),
                    },
                );
                let phase_after = guard.state.phase.name();
                let dur = self
                    .deps
                    .clock
                    .now_monotonic_ms()
                    .as_u64()
                    .saturating_sub(started_mono);
                trace_kernel_step(
                    session_id,
                    turn_before.as_deref(),
                    phase_before,
                    phase_after,
                    "cancel_requested",
                    if actions.is_empty() { "noop" } else { "step" },
                    dur,
                );
                let waiter = apply_slot_post_cancel(
                    &mut guard,
                    &ws,
                    PostCancelArgs {
                        was_cancelling,
                        pause_inbox,
                        wait_for_release,
                        actions_non_empty: !actions.is_empty(),
                    },
                    &mut any_applied,
                    &mut paused_workspaces,
                );
                guard.arm_cancel_drain_deadline(
                    self.deps.clock.now_monotonic_ms().as_u64(),
                    self.cancel_drain_timeout,
                );
                guard.drain_wake.notify_one();
                (
                    actions,
                    guard.is_roost,
                    Arc::clone(&guard.drain_wake),
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    waiter,
                )
            };
            let (actions, is_roost, wake, port, waiter_opt) = step_res;
            if !actions.is_empty() {
                let sink = self.history_sink_for(&ws, session_id, is_roost);
                self.execute_cancel_action_sequence(
                    &ws,
                    session_id,
                    &slot,
                    &sink,
                    port.as_ref(),
                    actions,
                )
                .await;
            }
            wake.notify_one();
            if let Some(rx) = waiter_opt {
                waiters.push(rx);
            }
        }
        if let Some(req_tid) = target_turn_id
            && !any_applied
            && self
                .cancel_pending_or_queued_target(workspace_id, session_id, req_tid, pause_inbox)
                .await
        {
            any_applied = true;
        }
        for ws in &paused_workspaces {
            persist_pause_inbox_and_mq(&self.deps, ws, session_id);
        }
        if wait_for_release {
            let max_wait =
                self.cancel_drain_timeout + self.settling_timeout + Duration::from_secs(2);
            wait_cancel_waiters(waiters, max_wait).await;
        }
        CancelOutcome {
            applied: any_applied,
            paused_inbox: !paused_workspaces.is_empty(),
        }
    }

    async fn execute_cancel_action_sequence(
        &self,
        ws: &WorkspaceId,
        session_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port: Option<&Arc<dyn AcpSessionPort>>,
        actions: Vec<KernelAction>,
    ) {
        self.execute_lifecycle_actions(ws, session_id, None, None, None, slot, sink, port, actions)
            .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_lifecycle_actions(
        &self,
        ws: &WorkspaceId,
        session_id: &str,
        assistant_override: Option<&str>,
        settling_guard: Option<&tokio::sync::MutexGuard<'_, ()>>,
        workdir: Option<PathBuf>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port: Option<&Arc<dyn AcpSessionPort>>,
        actions: Vec<KernelAction>,
    ) {
        // Phase ordering invariant: CancelPendingPermission MUST precede InterruptAgent (session/cancel),
        // and PersistEarlyCancelOutcome persists canceled status before EndAcpState.
        for action in actions {
            match execute_or_classify_loro_action(
                sink,
                &self.deps.clock,
                assistant_override,
                false,
                action,
            )
            .await
            {
                LoroActionStep::CancelPendingPermission {
                    turn_id,
                    request_id,
                } => {
                    let perm_meta = slot.lock().pending_perm_meta.remove(&request_id);
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    let owned_aid;
                    let aid = match assistant_override {
                        Some(a) => a,
                        None => {
                            owned_aid = format!("assistant-{turn_id}");
                            &owned_aid
                        }
                    };
                    cancel_pending_permission_sink(
                        sink, ws, session_id, &turn_id, aid, request_id, perm_meta, port, now_ms,
                    )
                    .await;
                }
                LoroActionStep::InterruptAgent => {
                    if let Some(p) = port {
                        let p_owned = Arc::clone(p);
                        if let Ok(res) =
                            tokio::task::spawn_blocking(move || p_owned.cancel_turn()).await
                        {
                            res.log_debug_if_err("loro_runner.interrupt_agent");
                        }
                    }
                }
                LoroActionStep::RetireAgent { agent_instance_id } => {
                    self.retire_warm_agent(slot, Some(&agent_instance_id)).await;
                }
                LoroActionStep::DetachAgentBackgroundCleanup { agent_instance_id } => {
                    self.detach_warm_agent_background(slot, &agent_instance_id);
                }
                LoroActionStep::BeginSettling {
                    turn_id,
                    generation,
                    reason,
                    outcome,
                    finalization_ctx,
                } => {
                    let owned_aid;
                    let aid = match assistant_override {
                        Some(a) => a,
                        None => {
                            owned_aid = format!("assistant-{turn_id}");
                            &owned_aid
                        }
                    };
                    let err_text = match &reason {
                        TurnTerminalReason::AgentFailed { code } => Some(code.clone()),
                        _ => None,
                    };
                    if let Some(sg) = settling_guard {
                        self.run_settling_locked(
                            sg,
                            ws,
                            session_id,
                            &turn_id,
                            aid,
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
                    } else {
                        self.run_settling(
                            ws,
                            session_id,
                            &turn_id,
                            aid,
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
                LoroActionStep::PublishRunningPresence { reason } => {
                    publish_running_presence_for_slot(sink, &self.deps.clock, slot, reason, None)
                        .await;
                }
                LoroActionStep::FinalizeTurn {
                    turn_id,
                    reason,
                    outcome,
                } => {
                    let owned_aid;
                    let aid = match assistant_override {
                        Some(a) => a,
                        None => {
                            owned_aid = format!("assistant-{turn_id}");
                            &owned_aid
                        }
                    };
                    self.finalize_turn_step(
                        ws,
                        session_id,
                        &turn_id,
                        aid,
                        &reason,
                        outcome,
                        "Turn cancelled before start",
                        slot,
                        sink,
                    )
                    .await;
                }
                LoroActionStep::Done
                | LoroActionStep::PrepareNewAgent { .. }
                | LoroActionStep::ReuseWarmAgent { .. }
                | LoroActionStep::StartAgentPrompt { .. }
                | LoroActionStep::AppendAssistantOutput { .. }
                | LoroActionStep::AppendAssistantThought { .. }
                | LoroActionStep::PublishPermissionPrompt
                | LoroActionStep::ForwardPermissionReply { .. }
                | LoroActionStep::SendAgentSteer { .. }
                | LoroActionStep::SteerRejected { .. } => {}
            }
        }
    }

    pub(crate) async fn reply_permission(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        decision: &PermissionDecision,
    ) -> bool {
        self.apply_permission_reply(workspace_id, session_id, decision, None)
            .await
    }

    async fn apply_permission_reply(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        decision: &PermissionDecision,
        stored: Option<(&PermissionOwner, &str)>,
    ) -> bool {
        let targets = self.existing_targets(workspace_id, session_id);
        for (ws, slot) in targets {
            let (actions, is_roost, port, active_tid, perm_meta) = {
                let mut guard = slot.lock();
                // Claim the reply in the same critical section as the ownership
                // check. A later turn may reuse both the request and tool IDs.
                let SessionPhase::Running(running) = &guard.state.phase else {
                    continue;
                };
                let Some(pending) = running.pending_permissions.get(&decision.request_id) else {
                    continue;
                };
                let Some(meta) = guard.pending_perm_meta.get(&decision.request_id) else {
                    continue;
                };
                if meta.owner.generation != running.generation
                    || meta.tool_call_id != pending.tool_call_id
                    || stored.is_some_and(|(owner, tool)| {
                        owner != &meta.owner || tool != meta.tool_call_id
                    })
                {
                    continue;
                }
                let Some(perm_meta) = guard.pending_perm_meta.remove(&decision.request_id) else {
                    continue;
                };
                let actions = self.step_locked(
                    &mut guard,
                    session_id,
                    KernelEvent::UserRepliedPermission {
                        request_id: decision.request_id.clone(),
                        selected_option_id: decision.selected_option_id.clone(),
                        cancelled: decision.cancelled,
                    },
                    "user_replied_permission",
                );
                (
                    actions,
                    guard.is_roost,
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    active_turn_id(&guard.state).map(ToOwned::to_owned),
                    perm_meta,
                )
            };
            let sink = self.history_sink_for(&ws, session_id, is_roost);
            let mut forwarded = false;
            for action in actions {
                match execute_or_classify_loro_action(
                    &sink,
                    &self.deps.clock,
                    active_tid.as_deref(),
                    false,
                    action,
                )
                .await
                {
                    LoroActionStep::ForwardPermissionReply {
                        request_id,
                        selected_option_id,
                        cancelled,
                    } => {
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        if forward_loro_permission_reply(
                            &sink,
                            &perm_meta,
                            port.as_ref(),
                            &ws,
                            session_id,
                            stored.is_none(),
                            request_id,
                            selected_option_id,
                            cancelled,
                            decision.notes.clone(),
                            now_ms,
                        )
                        .await
                        {
                            forwarded = true;
                        }
                    }
                    LoroActionStep::PublishRunningPresence { reason } => {
                        publish_running_presence_for_slot(
                            &sink,
                            &self.deps.clock,
                            &slot,
                            reason,
                            None,
                        )
                        .await;
                    }
                    LoroActionStep::Done
                    | LoroActionStep::PrepareNewAgent { .. }
                    | LoroActionStep::ReuseWarmAgent { .. }
                    | LoroActionStep::RetireAgent { .. }
                    | LoroActionStep::DetachAgentBackgroundCleanup { .. }
                    | LoroActionStep::StartAgentPrompt { .. }
                    | LoroActionStep::AppendAssistantOutput { .. }
                    | LoroActionStep::AppendAssistantThought { .. }
                    | LoroActionStep::PublishPermissionPrompt
                    | LoroActionStep::CancelPendingPermission { .. }
                    | LoroActionStep::SendAgentSteer { .. }
                    | LoroActionStep::SteerRejected { .. }
                    | LoroActionStep::InterruptAgent
                    | LoroActionStep::BeginSettling { .. }
                    | LoroActionStep::FinalizeTurn { .. } => {}
                }
            }
            slot.lock().drain_wake.notify_one();
            if forwarded {
                return true;
            }
        }
        false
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
        if reconcile_loro_session_startup_processing(
            &sink,
            self.is_workspace_encrypted(workspace_id),
            meta,
            turn_id,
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
                if guard.ownership_lost {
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
                runner
                    .drain_session_loop(workspace_id, session_id, slot)
                    .await;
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

    pub(super) async fn reschedule_if_owned_in_meta(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let restored = dp_read_session_meta_entry(
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
        )
        .await
        .ok()
        .flatten()
        .is_some_and(|info| {
            info.machine_id == self.deps.machine_id.0 && !info.is_archived && !info.is_deleted
        });
        if restored {
            self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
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
        let mut skip_auto_promote = false;
        loop {
            {
                let mut guard = slot.lock();
                if self.shutdown_token.is_cancelled() || guard.ownership_lost {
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
                Ok(None) | Err(_) => break,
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

            let next_turn = if selected_pending.is_some() {
                selected_pending
            } else {
                match self
                    .take_next_rpc_pending_turn(&workspace_id, &session_id)
                    .await
                {
                    Ok(turn) => turn,
                    Err(err) => {
                        lody_telemetry::tracing::warn!(error = %err, "RPC history check failed");
                        break;
                    }
                }
            };

            if let Some(turn) = next_turn {
                if self.shutdown_token.is_cancelled() {
                    break;
                }
                wake_guard.ran_any_turn = true;
                self.execute_turn(&workspace_id, &session_id, &meta, turn, &slot)
                    .await;
                let (was_cancelled, was_interrupt) = {
                    let mut guard = slot.lock();
                    let cancelled =
                        guard.state.live_snapshot().state == "idle" && guard.interrupt_cancel;
                    let cancel_sig = guard.turn_cancel.is_cancelled();
                    let interrupt = std::mem::take(&mut guard.interrupt_cancel);
                    (cancel_sig || cancelled, interrupt)
                };
                skip_auto_promote = was_cancelled && !was_interrupt;
                if !skip_auto_promote
                    && !self.shutdown_token.is_cancelled()
                    && self
                        .promote_first_queued(&workspace_id, &session_id, is_roost, &slot)
                        .await
                {
                    continue;
                }
                continue;
            }

            if !skip_auto_promote
                && !self.shutdown_token.is_cancelled()
                && self
                    .promote_first_queued(&workspace_id, &session_id, is_roost, &slot)
                    .await
            {
                continue;
            }

            // Atomically verify no new work landed and clear `drain_active` while holding `slot`.
            let (should_continue, exited_archived, rescan_req) = {
                let mut guard = slot.lock();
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
                    (false, archived, rescan)
                } else {
                    let more_pending = guard.drain_rescan_requested
                        || guard.doc_repair_requested
                        || self
                            .data_plane
                            .read_pending_loro_session_turns(&workspace_id, &session_id)
                            .ok()
                            .is_some_and(|v| !v.is_empty())
                        || self.has_rpc_pending_turn(&workspace_id.0, &session_id);
                    if more_pending {
                        guard.drain_rescan_requested = false;
                        (true, false, false)
                    } else {
                        guard.set_drain_active(false);
                        drain_guard.armed = false;
                        (false, false, false)
                    }
                }
            };
            if should_continue {
                skip_auto_promote = false;
                continue;
            }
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

    async fn promote_first_queued(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        slot: &Arc<Mutex<SessionSlot>>,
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
        promote_first_queued_loro(
            &self.deps,
            &self.data_plane,
            &self.push_sink,
            &self.roost_mutated,
            workspace_id,
            session_id,
            is_roost,
            slot,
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
        slot: &Arc<Mutex<SessionSlot>>,
    ) {
        SessionSlot::stop_idle_pump(slot).await;
        if slot.lock().ownership_lost
            || slot.lock().state.is_archived()
            || self.shutdown_token.is_cancelled()
        {
            return;
        }

        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let turn_id = turn.turn_id.clone();
        let assistant_id = format!("assistant-{turn_id}");
        {
            let mut guard = slot.lock();
            guard.in_flight_turn_id = Some(turn_id.clone());
            guard.pre_submit_canceled_turn_id = None;
            guard.absorbed_turn_ids.clear();
            guard.absorbed_turn_ids.push(turn_id.clone());
            guard.active_assistant_id = Some(assistant_id.clone());
        }
        let _in_flight_guard = InFlightTurnGuard {
            slot: Arc::clone(slot),
        };
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        if self.is_pre_start_canceled(workspace_id, session_id, &turn_id) {
            self.finish_pre_submit_canceled(
                workspace_id,
                session_id,
                &turn_id,
                &assistant_id,
                slot,
                &sink,
            )
            .await;
            roost_steer::clear_slot_active_assistant_id(slot);
            return;
        }
        let workspace_encrypted = self.is_workspace_encrypted(workspace_id);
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
        )
        .await
        {
            Ok(prepared) => prepared,
            Err(reason) => {
                self.finish_prepare_start_failed(
                    workspace_id,
                    session_id,
                    &turn_id,
                    &assistant_id,
                    &reason,
                    slot,
                );
                return;
            }
        };
        let (cfg, cwd, fingerprint) = (prepared.cfg, prepared.cwd, prepared.fingerprint);
        if slot.lock().ownership_lost
            || slot.lock().state.is_archived()
            || self.shutdown_token.is_cancelled()
        {
            roost_steer::clear_slot_active_assistant_id(slot);
            return;
        }
        if self.is_turn_canceled_before_submit(workspace_id, session_id, slot, &turn_id) {
            self.finish_pre_submit_canceled(
                workspace_id,
                session_id,
                &turn_id,
                &assistant_id,
                slot,
                &sink,
            )
            .await;
            roost_steer::clear_slot_active_assistant_id(slot);
            return;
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
                self.finish_simple_failure(
                    workspace_id,
                    session_id,
                    &turn_id,
                    &assistant_id,
                    &reason,
                    slot,
                    &sink,
                )
                .await;
                return;
            }
        };

        // A synced turn row contains neither a verified requester nor a proof for its MCP IDs.
        let external_mcp_mounts = resolve_external_mcp_for_turn(
            Some(Arc::clone(&self.data_plane)),
            workspace_id,
            &SessionId(session_id.to_owned()),
            turn.mcp_server_ids.clone(),
            McpTurnContext::for_synced_turn(
                Arc::clone(&self.deps.engine),
                workspace_encrypted,
                self.mcp_workspace_trust.clone(),
            ),
        )
        .await;
        let mcp_selection_digest = external_mcp_digest(&external_mcp_mounts);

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
                    return;
                }
                if meta.is_archived {
                    self.archive_session(workspace_id, session_id).await;
                    roost_steer::clear_slot_active_assistant_id(slot);
                    return;
                }
                meta
            }
            Ok(None) | Err(_) => {
                roost_steer::clear_slot_active_assistant_id(slot);
                return;
            }
        };
        if slot.lock().ownership_lost
            || slot.lock().state.is_archived()
            || self.shutdown_token.is_cancelled()
        {
            roost_steer::clear_slot_active_assistant_id(slot);
            return;
        }
        if fresh_meta.last_handled_user_msg_id.as_deref() == Some(turn_id.as_str()) {
            roost_steer::clear_slot_active_assistant_id(slot);
            return;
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
            self.finish_pre_submit_canceled(
                workspace_id,
                session_id,
                &turn_id,
                &assistant_id,
                slot,
                &sink,
            )
            .await;
            roost_steer::clear_slot_active_assistant_id(slot);
            return;
        }

        let started_ms = self.deps.clock.now_epoch_ms().as_u64();
        let model_info = turn.model_id.as_ref().map(|m| {
            json!({
                "modelId": m,
                "name": m,
            })
        });
        let sink = sink.for_streaming_turn(workspace_encrypted);
        if sink
            .mark_turn_processing_checked(
                &turn_id,
                &assistant_id,
                started_ms,
                &started_iso,
                model_info,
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

        let (raw_turn_input_cfg, meta_fields) = self
            .read_turn_provenance_and_meta(workspace_id, session_id, &turn_id)
            .await;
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

        self.execute_turn_inner(
            workspace_id,
            session_id,
            meta,
            &turn,
            &turn_id,
            &assistant_id,
            &cfg,
            switching_agent,
            handover.as_ref(),
            &cwd,
            &fingerprint,
            &external_mcp_mounts,
            &mcp_selection_digest,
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
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_turn_inner(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        meta: &LoroMetaSessionInfo,
        turn: &LoroPendingUserTurn,
        turn_id: &str,
        assistant_id: &str,
        cfg: &AgentConfigRecord,
        switching_agent: bool,
        handover: Option<&AgentSwitchHandoverPlan>,
        cwd: &Path,
        fingerprint: &str,
        external_mcp_mounts: &[McpServerMount],
        mcp_selection_digest: &str,
        workspace_encrypted: bool,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        mut actions: VecDeque<KernelAction>,
    ) {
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
                        let history_sync_timeout = *self.history_sync_timeout.read();
                        let push_sink = self.push_sink.read().clone();
                        let Some(spawn_res) =
                            run_cancellable_prepare_agent_spawn(PrepareAgentSpawnArgs {
                                deps: Arc::clone(&self.deps),
                                data_plane: Arc::clone(&self.data_plane),
                                mcp_endpoint: Arc::clone(&self.mcp_endpoint),
                                mcp_stdio_mount_builder: self.mcp_stdio_mount_builder.clone(),
                                warm_agent_seq: Arc::clone(&self.warm_agent_seq),
                                shutdown_token: self.shutdown_token.clone(),
                                history_sync_timeout,
                                workspace_id: workspace_id.clone(),
                                session_id: session_id.to_string(),
                                cfg: cfg.clone(),
                                meta: meta.clone(),
                                turn_id: turn_id.to_string(),
                                switching_agent,
                                cwd: cwd.to_path_buf(),
                                fingerprint: fingerprint.to_string(),
                                external_mcp_mounts: external_mcp_mounts.to_vec(),
                                mcp_selection_digest: mcp_selection_digest.to_owned(),
                                generation,
                                slot: Arc::clone(slot),
                                sink: sink.clone(),
                                push_sink,
                            })
                            .await
                        else {
                            return;
                        };
                        match spawn_res {
                            Ok(outcome) => {
                                let still_preparing = matches!(
                                    &slot.lock().state.phase,
                                    SessionPhase::Preparing { generation: g, .. } if *g == generation
                                );
                                if !still_preparing {
                                    self.drop_warm_agent(slot).await;
                                } else {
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
                            guard
                                .warm
                                .as_ref()
                                .filter(|w| !w.exited.load(Ordering::SeqCst))
                                .map(|w| {
                                    w.active_generation.store(generation.0, Ordering::SeqCst);
                                    (
                                        WarmAgentHandle {
                                            agent_instance_id: w.instance_id.clone(),
                                            adapter_id: w.fingerprint.clone(),
                                            mcp_selection_digest: w.mcp_selection_digest.clone(),
                                            owner_user_id: owner_uid,
                                            advertises_session_activity: true,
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
                    }
                    LoroActionStep::StartAgentPrompt { generation } => {
                        if slot.lock().ownership_lost
                            || slot.lock().state.is_archived()
                            || self.shutdown_token.is_cancelled()
                        {
                            self.drop_warm_agent(slot).await;
                            return;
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
                        let e2ee_ctrl = self.local_e2ee_control.read().clone();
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
                        )
                        .await
                        {
                            DispatchPromptOutcome::Started => {
                                prepared_ready = true;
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
                        self.finalize_turn_step(
                            workspace_id,
                            session_id,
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
                                options,
                            } => {
                                self.handle_inbound_permission(
                                    workspace_id,
                                    session_id,
                                    generation,
                                    turn_id,
                                    assistant_id,
                                    request_id,
                                    tool_call_id,
                                    title,
                                    options,
                                    slot,
                                    sink,
                                    &mut text_buf,
                                    &mut thought_buf,
                                )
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
            };

            drop(ev_rx);
            self.flush_text_thought(sink, turn_id, assistant_id, &mut thought_buf, &mut text_buf)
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
                        workspace_id,
                        session_id,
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
                    if settle_tid != turn_id && matches!(reason, TurnTerminalReason::Completed) {
                        sink.persist_user_turn_outcome(turn_id, "handled", false)
                            .await;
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

    #[allow(clippy::too_many_arguments)]
    async fn apply_running_actions_checking_exit(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        assistant_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port_opt: Option<&Arc<dyn AcpSessionPort>>,
        actions: Vec<KernelAction>,
        text_buf: &mut String,
        thought_buf: &mut String,
    ) -> Option<LoroTurnLoopExit> {
        let mut exit_decision: Option<LoroTurnLoopExit> = None;
        let mut retry_actions = Vec::new();
        for action in actions {
            match action {
                KernelAction::BeginSettling {
                    turn_id: tid,
                    generation: g,
                    reason,
                    outcome,
                    finalization_ctx,
                } => {
                    exit_decision = Some(LoroTurnLoopExit::Settling {
                        turn_id: tid,
                        generation: g,
                        reason,
                        outcome,
                        finalization_ctx,
                        acp_already_ended: true,
                    });
                }
                act @ KernelAction::PrepareNewAgent { .. } => {
                    retry_actions.push(act);
                }
                other => {
                    self.execute_running_action(
                        workspace_id,
                        session_id,
                        assistant_id,
                        slot,
                        sink,
                        port_opt,
                        other,
                        text_buf,
                        thought_buf,
                    )
                    .await;
                }
            }
        }
        if !retry_actions.is_empty() && exit_decision.is_none() {
            exit_decision = Some(LoroTurnLoopExit::RetryPrepare(retry_actions));
        }
        exit_decision
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_running_action(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        assistant_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        port: Option<&Arc<dyn AcpSessionPort>>,
        action: KernelAction,
        text_buf: &mut String,
        thought_buf: &mut String,
    ) {
        execute_running_loro_action(
            &self.deps,
            workspace_id,
            session_id,
            assistant_id,
            slot,
            sink,
            port,
            action,
            text_buf,
            thought_buf,
        )
        .await;
    }

    async fn execute_background_or_config_action(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        action: &KernelAction,
    ) {
        execute_background_or_config_loro_action(&self.deps, slot, sink, action).await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_settling(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        assistant_id: &str,
        generation: Generation,
        reason: TurnTerminalReason,
        outcome: TurnOutcome,
        finalization_ctx: FinalizationContext,
        error_text: Option<String>,
        workdir: Option<PathBuf>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        acp_already_ended: bool,
    ) {
        let settling_mutex = slot.lock().settling_mutex.clone();
        let settling_guard = settling_mutex.lock().await;
        self.run_settling_locked(
            &settling_guard,
            workspace_id,
            session_id,
            turn_id,
            assistant_id,
            generation,
            reason,
            outcome,
            finalization_ctx,
            error_text,
            workdir,
            slot,
            sink,
            acp_already_ended,
        )
        .await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_settling_locked(
        &self,
        _settling_guard: &tokio::sync::MutexGuard<'_, ()>,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
        assistant_id: &str,
        generation: Generation,
        reason: TurnTerminalReason,
        outcome: TurnOutcome,
        finalization_ctx: FinalizationContext,
        error_text: Option<String>,
        workdir: Option<PathBuf>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        acp_already_ended: bool,
    ) {
        let still_settling_this_gen = !slot.lock().ownership_lost
            && matches!(
                &slot.lock().state.phase,
                SessionPhase::Settling { generation: g, .. } if *g == generation
            );
        if !still_settling_this_gen {
            slot.lock().resolve_cancel_waiters();
            return;
        }
        let budgets = FinalizationStageBudgets {
            diff_capture: self.settling_timeout,
            drain_acp: self.cancel_drain_timeout,
            ..Default::default()
        };

        let turn_cancel = { slot.lock().turn_cancel.clone() };
        let slot_for_release = Arc::clone(slot);
        let sid_owned = session_id.to_string();
        let deps_owned = Arc::clone(&self.deps);
        let cancel_drain_timeout = self.cancel_drain_timeout;

        let port_for_cancel = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
        let pending_perms: Vec<(String, Option<PendingPermMeta>)> = {
            let mut guard = slot.lock();
            if let SessionPhase::Settling { .. } = &guard.state.phase {
                guard.pending_perm_meta.drain_all_keys()
            } else {
                Vec::new()
            }
        };

        let sink_ref: &dyn SessionHistorySink = sink;
        let hooks = FinalizationHooks {
            cancel_pending_permissions: if pending_perms.is_empty() {
                None
            } else {
                let tid = turn_id.to_string();
                let aid = assistant_id.to_string();
                let clock = Arc::clone(&self.deps.clock);
                Some(Box::new(move || {
                    let tid = tid.clone();
                    let aid = aid.clone();
                    let clock = Arc::clone(&clock);
                    let pending_perms = pending_perms.clone();
                    let port_for_cancel = port_for_cancel.clone();
                    Box::pin(async move {
                        cancel_pending_permissions_for_settling(
                            sink_ref,
                            &clock,
                            &tid,
                            &aid,
                            pending_perms,
                            port_for_cancel,
                        )
                        .await;
                    })
                }))
            },
            drain_acp_turn: if acp_already_ended {
                None
            } else {
                let events_rx_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.events_rx));
                Some(Box::new(move || {
                    let events_rx_opt = events_rx_opt.clone();
                    Box::pin(async move {
                        if let Some(rx_arc) = events_rx_opt {
                            drain_loro_acp_turn(rx_arc, generation, cancel_drain_timeout).await;
                        }
                    })
                }))
            },
            release_turn_slot: Some(Box::new(move || {
                let started_mono = deps_owned.clock.now_monotonic_ms().as_u64();
                let mut guard = slot_for_release.lock();
                guard.turn_generation_active = None;
                let phase_before = guard.state.phase.name();
                let generation = settle_gen_or(generation, &guard.state.phase);
                let (_, _actions) = step(
                    &mut guard.state,
                    KernelEvent::SettlingCompleted { generation },
                );
                let phase_after = guard.state.phase.name();
                guard.resolve_cancel_waiters();
                let duration_ms = deps_owned
                    .clock
                    .now_monotonic_ms()
                    .as_u64()
                    .saturating_sub(started_mono);
                trace_kernel_step(
                    &sid_owned,
                    None,
                    phase_before,
                    phase_after,
                    "release_turn_slot",
                    "step",
                    duration_ms,
                );
            })),
            await_native_work: None,
            notify_completion: None,
        };

        let settled_error_text = error_text.clone();
        let report = run_finalization_pipeline(
            FinalizationRunnerInput {
                workspace_id,
                session_id,
                turn_id,
                assistant_id,
                outcome,
                reason: &reason,
                finalization_ctx,
                error_text,
                workdir,
                diff_scope: DiffCaptureScopeFallback::default_scope(),
                diff_store: &self.deps.diff_store,
                clock: &self.deps.clock,
                sink: sink_ref,
                cancel_signal: Some(&turn_cancel),
                phase_before: "settling",
                phase_after: "idle",
                budgets,
            },
            hooks,
        )
        .await;
        if report.history_persist_failed {
            let persist_err = sink.unconfirmed_write_error().unwrap_or_else(|| {
                "history persistence failed during turn finalization".to_string()
            });
            lody_telemetry::tracing::error!(
                workspace_id = %workspace_id.0,
                session_id = %session_id,
                turn_id = %turn_id,
                error = %persist_err,
                "loro_session_runner: history persistence failed; withholding handled turn settlement"
            );
            let turn_ids = take_settled_turn_ids(slot, turn_id);
            self.emit_turn_settlement(LoroTurnSettlement::failed(
                workspace_id,
                session_id,
                turn_ids,
                assistant_id,
                persist_err,
            ));
        } else {
            self.emit_settling_outcome(
                workspace_id,
                session_id,
                turn_id,
                assistant_id,
                outcome,
                settled_error_text,
                slot,
            );
        }
    }

    async fn flush_text_thought(
        &self,
        sink: &LoroHistorySink,
        turn_id: &str,
        assistant_id: &str,
        thought_buf: &mut String,
        text_buf: &mut String,
    ) {
        flush_text_thought_buffers(sink, turn_id, assistant_id, thought_buf, text_buf).await;
    }

    async fn drop_warm_agent(&self, slot: &Arc<Mutex<SessionSlot>>) {
        SessionSlot::retire_warm_from_slot(slot, None).await;
    }

    async fn retire_warm_agent(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        expected_instance_id: Option<&str>,
    ) {
        SessionSlot::retire_warm_from_slot(slot, expected_instance_id).await;
    }

    fn detach_warm_agent_background(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        agent_instance_id: &str,
    ) {
        SessionSlot::detach_warm_from_slot(slot, agent_instance_id);
    }

    fn spawn_idle_pump_if_warm(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        slot: Arc<Mutex<SessionSlot>>,
    ) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let Some((events_rx, generation, is_roost)) = ({
            let guard = slot.lock();
            if guard.idle_pump.is_some() || guard.state.is_archived() {
                return;
            }
            guard.warm.as_ref().and_then(|w| {
                if w.exited.load(Ordering::SeqCst) {
                    return None;
                }
                let active_gen = Generation(guard.state.next_generation.0.saturating_sub(1).max(1));
                Some((Arc::clone(&w.events_rx), active_gen, guard.is_roost))
            })
        }) else {
            return;
        };

        let stop_notify = Arc::new(Notify::new());
        let stop_wait = Arc::clone(&stop_notify);
        let runner = self.clone();
        let slot_for_task = Arc::clone(&slot);
        let join = tokio::spawn(async move {
            let sink = runner.history_sink_for(&workspace_id, &session_id, is_roost);
            let mut rx = events_rx.lock().await;
            loop {
                tokio::select! {
                    _ = stop_wait.notified() => break,
                    maybe_ev = rx.recv() => {
                        let Some((ev_gen, ev)) = maybe_ev.map(TaggedAcpEvent::into_parts) else {
                            let actions = runner.step_slot(
                                &slot_for_task,
                                &session_id,
                                KernelEvent::NativeWorkProcessExited {
                                    generation,
                                    exit_code: None,
                                },
                                "idle_acp_channel_closed",
                            );
                            for action in &actions {
                                runner.execute_background_or_config_action(
                                    &slot_for_task,
                                    &sink,
                                    action,
                                ).await;
                            }
                            break;
                        };
                        if ev_gen != generation && is_turn_scoped_acp_event(&ev) {
                            continue;
                        }
                        let now_ms = runner.deps.clock.now_epoch_ms().as_u64();
                        if runner.handle_session_info_acp_event(
                            &workspace_id,
                            &session_id,
                            &ev,
                            now_ms,
                        ) {
                            continue;
                        }
                        let Some(kernel_ev) = map_idle_acp_event_to_kernel(ev, generation, now_ms, || {
                            if let Some(w) = slot_for_task.lock().warm.as_ref() {
                                w.exited.store(true, Ordering::SeqCst);
                            }
                        }) else {
                            continue;
                        };
                        let should_break = matches!(kernel_ev, KernelEvent::NativeWorkProcessExited { .. });
                        let actions = runner.step_slot(&slot_for_task, &session_id, kernel_ev, "idle_acp_pump");
                        for action in &actions {
                            runner.execute_background_or_config_action(
                                &slot_for_task,
                                &sink,
                                action,
                            ).await;
                        }
                        if should_break {
                            break;
                        }
                    }
                }
            }
        });

        slot.lock().idle_pump = Some(IdlePumpHandle { stop_notify, join });
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_inbound_permission(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        generation: Generation,
        turn_id: &str,
        assistant_id: &str,
        request_id: String,
        tool_call_id: String,
        title: String,
        options: Vec<Value>,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        text_buf: &mut String,
        thought_buf: &mut String,
    ) {
        self.flush_text_thought(sink, turn_id, assistant_id, thought_buf, text_buf)
            .await;
        emit_parity_event(&ParityTraceEvent::PermissionRequested {
            workspace_id: workspace_id.0.clone(),
            session_id: session_id.to_string(),
            request_id: request_id.clone(),
        });
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let auto_resolve_at_ms = extract_auto_resolve_at_ms(&options);
        let actions = {
            let mut guard = slot.lock();
            if !matches!(&guard.state.phase, SessionPhase::Running(running) if running.generation == generation)
            {
                return;
            }
            guard.pending_perm_meta.insert(
                request_id.clone(),
                PendingPermMeta {
                    owner: PermissionOwner {
                        generation,
                        user_turn_id: turn_id.to_owned(),
                        assistant_id: assistant_id.to_owned(),
                    },
                    tool_call_id: tool_call_id.clone(),
                    options: options.clone(),
                },
            );
            self.step_locked(
                &mut guard,
                session_id,
                KernelEvent::AgentRequestedPermission {
                    generation,
                    request_id,
                    tool_call_id,
                    requested_at_ms: now_ms,
                    auto_resolve_at_ms,
                },
                "permission_requested",
            )
        };
        let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
        for action in actions {
            match action {
                KernelAction::PublishPermissionPrompt {
                    request_id: req_id,
                    tool_call_id: tcid,
                    ..
                } => {
                    sink.publish_permission_prompt(
                        turn_id,
                        assistant_id,
                        PermissionPromptInput {
                            request_id: req_id,
                            tool_call_id: tcid,
                            title: Some(title.clone()),
                            options: options.clone(),
                            now_ms,
                        },
                    )
                    .await;
                    self.check_permission_replies(workspace_id, session_id)
                        .await;
                }
                // The prompt sink already published the waiting state. Do not
                // overwrite a user's immediate reply with another waiting status.
                KernelAction::PublishRunningPresence {
                    reason: PresencePublishReason::WaitingPermission,
                } => {}
                other => {
                    self.execute_running_action(
                        workspace_id,
                        session_id,
                        assistant_id,
                        slot,
                        sink,
                        port_opt.as_ref(),
                        other,
                        text_buf,
                        thought_buf,
                    )
                    .await;
                }
            }
        }
    }
}
