use crate::actor::extract_auto_resolve_at_ms;
use crate::finalize_runner::{
    FinalizationHooks, FinalizationRunnerInput, FinalizationStageBudgets,
    run_finalization_pipeline, trace_kernel_step,
};
use crate::kernel_action_exec::{
    DispatchPromptOutcome, DrainActiveGuard, IdlePumpHandle, LoroActionStep, LoroPendingExit,
    LoroTurnLoopExit, RunningAcpEventStep, SessionSlot, TaggedAcpEvent, WarmAgentSpawnRequest,
    build_live_status_from_slot, cancel_pending_permissions_for_settling, compute_pending_exit,
    dispatch_loro_prompt_to_port, dp_lookup_owned_session_meta, dp_read_pending_turns,
    dp_read_session_control, drain_loro_acp_turn, execute_or_classify_loro_action,
    forward_loro_permission_reply, is_turn_scoped_acp_event, map_idle_acp_event_to_kernel,
    spawn_and_install_warm_agent, translate_running_acp_event,
};
use crate::loro_cancel::{
    CancelOutcome, DocCancelResolution, PostCancelArgs, SeenCancelMarkerMap, SlotCancelCtx,
    SlotCancelPrecheck, apply_slot_post_cancel, execute_subagent_cancel, find_active_subagent_port,
    handle_empty_targets_cancel, is_cancel_marker_seen, normalize_cancel_id_marker,
    persist_pause_inbox_and_mq, precheck_slot_cancel, resolve_doc_cancel_async,
    resolve_meta_cancel_async, wait_cancel_waiters,
};
use crate::loro_local_project_delete::{
    LocalProjectDeleteCoordinator, process_delete_local_project_commands,
};
use crate::loro_session_lifecycle::{
    ArchiveTombstoneMap, SessionSlotMap, WorkspaceMetaLifecycleState, clear_archive_tombstone,
    dp_discard_legacy_flock_commands, dp_list_machine_sessions_checked, dp_read_session_meta_entry,
    evict_archived_idle_slot, evict_slot_if_same, evict_unstarted_idle_slot,
    execute_background_or_config_loro_action, execute_running_loro_action,
    promote_first_queued_loro, wait_for_slot_drain_finish, workspace_slot_session_ids,
};
use crate::loro_workdir::prepare_loro_turn_start;
use crate::mcp_mounts::{external_mcp_digest, resolve_external_mcp};
use crate::session_history_sink::{
    DiffCaptureScopeFallback, DrainAllPermMeta as _, LoroHistorySink, PendingPermMeta,
    PermissionOwner, PermissionPromptInput, RoostMutatedCallback, SessionHistorySink,
    active_turn_id, cancel_pending_permission_sink, finish_loro_simple_failure,
    flush_text_thought_buffers, is_switching_agent_config, publish_running_presence_for_slot,
    reconcile_loro_session_startup_processing, settle_gen_or,
};
use crate::{DaemonDependencies, McpStdioMountBuilder};
use futures_util::future::join_all;
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{
    FinalizationContext, FrozenTurnInvocation, Generation, KernelAction, KernelEvent,
    PresencePublishReason, SessionPhase, SteerOutcome, TurnOutcome, TurnSourceKind,
    TurnTerminalReason, WarmAgentHandle, step,
};
use lody_ports::{
    AcpSessionPort, AgentConfigRecord, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    LoroMetaSessionInfo, LoroPendingUserTurn, McpServerMount, PermissionDecision, PortError,
    PortErrorKind, PortResult, SessionAttachmentPort, SessionId, SessionLiveStatus, SteerVerdict,
    WorkspaceId, WorkspaceSecurityMode,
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

mod rpc_turns;
use rpc_turns::RpcPendingTurnMap;
#[derive(Clone)]
pub(crate) struct LoroSessionRunner {
    deps: Arc<DaemonDependencies>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    attachments: Arc<dyn SessionAttachmentPort>,
    push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    roost_mutated: Arc<RwLock<Option<RoostMutatedCallback>>>,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    data_dir: Option<PathBuf>,
    settling_timeout: Duration,
    permission_timeout: Arc<RwLock<Duration>>,
    cancel_drain_timeout: Duration,
    slots: Arc<Mutex<SessionSlotMap>>,
    known_workspaces: Arc<Mutex<BTreeSet<String>>>,
    rpc_pending_turns: Arc<Mutex<RpcPendingTurnMap>>,
    seen_cancel_markers: SeenCancelMarkerMap,
    startup_recovered_sessions: Arc<Mutex<BTreeSet<(String, String)>>>,
    meta_lifecycle: Arc<WorkspaceMetaLifecycleState>,
    local_project_delete: Arc<LocalProjectDeleteCoordinator>,
    archived_sessions: Arc<RwLock<Option<ArchiveTombstoneMap>>>,
    warm_agent_seq: Arc<AtomicU64>,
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
            mcp_endpoint,
            mcp_stdio_mount_builder,
            data_dir: None,
            settling_timeout,
            permission_timeout: Arc::new(RwLock::new(permission_timeout)),
            cancel_drain_timeout,
            slots: Arc::new(Mutex::new(BTreeMap::new())),
            known_workspaces: Arc::new(Mutex::new(BTreeSet::new())),
            rpc_pending_turns: Arc::new(Mutex::new(BTreeMap::new())),
            seen_cancel_markers: Arc::new(Mutex::new(BTreeMap::new())),
            startup_recovered_sessions: Arc::new(Mutex::new(BTreeSet::new())),
            meta_lifecycle: Arc::new(WorkspaceMetaLifecycleState::default()),
            local_project_delete: Arc::new(LocalProjectDeleteCoordinator::default()),
            archived_sessions: Arc::new(RwLock::new(None)),
            warm_agent_seq: Arc::new(AtomicU64::new(1)),
            shutdown_token: CancellationToken::new(),
        }
    }

    pub(crate) fn with_data_dir(mut self, data_dir: Option<PathBuf>) -> Self {
        self.data_dir = data_dir;
        self
    }

    pub(crate) fn deps(&self) -> &Arc<DaemonDependencies> {
        &self.deps
    }

    pub(crate) fn data_plane(&self) -> Arc<dyn DataPlaneSyncPort> {
        Arc::clone(&self.data_plane)
    }

    pub(crate) fn data_dir(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    pub(crate) fn archived_sessions_handle(&self) -> Option<ArchiveTombstoneMap> {
        self.archived_sessions.read().clone()
    }

    pub(crate) fn has_session_slot(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        self.slots
            .lock()
            .contains_key(&(workspace_id.0.clone(), session_id.to_string()))
    }

    pub(crate) fn notify_room_public(&self, workspace_id: &str, room: DataPlaneRoom) {
        self.notify_room(workspace_id, room);
    }

    pub(crate) fn local_project_delete_coordinator(&self) -> &Arc<LocalProjectDeleteCoordinator> {
        &self.local_project_delete
    }

    pub(crate) fn set_archived_sessions(&self, tombstones: ArchiveTombstoneMap) {
        *self.archived_sessions.write() = Some(tombstones);
    }

    pub(crate) fn known_workspace_ids(&self) -> Vec<String> {
        self.known_workspaces.lock().iter().cloned().collect()
    }

    fn note_known_workspace(&self, workspace_id: &WorkspaceId) {
        if !workspace_id.0.is_empty() && workspace_id.0 != "*" {
            self.known_workspaces.lock().insert(workspace_id.0.clone());
        }
    }

    pub(crate) fn is_session_archived(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        self.slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .is_some_and(|slot| slot.lock().state.is_archived())
    }

    pub(crate) fn set_permission_timeout(&self, timeout: Duration) {
        *self.permission_timeout.write() = timeout;
        let timeout_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
        let map = self.slots.lock();
        for slot in map.values() {
            slot.lock().state.permission_timeout_ms = timeout_ms;
        }
    }

    pub(crate) fn set_push_sink(&self, sink: Arc<dyn DataPlanePushSink>) {
        *self.push_sink.write() = Some(sink);
    }

    pub(crate) fn set_roost_mutated_callback(&self, cb: RoostMutatedCallback) {
        *self.roost_mutated.write() = Some(cb);
    }

    #[cfg(test)]
    pub(crate) fn has_session(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        let key = (workspace_id.0.clone(), session_id.to_string());
        if self.slots.lock().contains_key(&key) {
            return true;
        }
        if self.rpc_pending_turns.lock().contains_key(&key) {
            return true;
        }
        false
    }

    pub(crate) fn active_session_ids(&self) -> Vec<String> {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let map = self.slots.lock();
        let mut active = Vec::new();
        for ((_, sid), slot) in &*map {
            let guard = slot.lock();
            if guard.state.is_busy() || guard.state.has_live_out_of_turn_work(now_ms) {
                active.push(sid.clone());
            }
        }
        active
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
            handle.spawn(async move {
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

    pub(crate) async fn steer_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        invocation: FrozenTurnInvocation,
    ) -> PortResult<SteerVerdict> {
        let targets = self.existing_targets(workspace_id, session_id);
        let Some((_, slot)) = targets.into_iter().next() else {
            return Err(PortError::new(
                PortErrorKind::NotFound,
                "session not active",
            ));
        };
        let (actions, port) = {
            let guard = slot.lock();
            let port = guard.warm.as_ref().map(|w| Arc::clone(&w.port));
            drop(guard);
            let actions = self.step_slot(
                &slot,
                session_id,
                KernelEvent::RequestSteer { invocation },
                "request_steer",
            );
            (actions, port)
        };
        let is_roost = slot.lock().is_roost;
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        let mut verdict = SteerVerdict::NotApplied;
        for action in actions {
            match execute_or_classify_loro_action(&sink, &self.deps.clock, None, false, action)
                .await
            {
                LoroActionStep::SteerRejected { reason } => {
                    return Err(PortError::new(PortErrorKind::Conflict, reason));
                }
                LoroActionStep::SendAgentSteer {
                    generation,
                    steer_turn_id,
                    prompt_text,
                } => {
                    let res = match &port {
                        Some(p) => {
                            let p_clone = Arc::clone(p);
                            let prompt = prompt_text.clone();
                            tokio::task::spawn_blocking(move || p_clone.steer(&prompt))
                                .await
                                .map_err(|e| {
                                    PortError::new(PortErrorKind::Internal, e.to_string())
                                })?
                        }
                        None => Ok(SteerVerdict::NotApplied),
                    };
                    let (v, outcome) = match res {
                        Ok(SteerVerdict::Applied) => (SteerVerdict::Applied, SteerOutcome::Applied),
                        Ok(SteerVerdict::NotApplied) => {
                            (SteerVerdict::NotApplied, SteerOutcome::NotApplied)
                        }
                        Ok(SteerVerdict::Unknown) | Err(_) => {
                            (SteerVerdict::Unknown, SteerOutcome::Unknown)
                        }
                    };
                    verdict = v;
                    if outcome == SteerOutcome::Applied {
                        drop(self.step_slot(
                            &slot,
                            session_id,
                            KernelEvent::UserTurnBecameDurable {
                                turn_id: steer_turn_id,
                            },
                            "steer_turn_durable",
                        ));
                    }
                    drop(self.step_slot(
                        &slot,
                        session_id,
                        KernelEvent::SteerVerdictReceived {
                            generation,
                            outcome,
                        },
                        "steer_verdict",
                    ));
                }
                LoroActionStep::Done
                | LoroActionStep::PrepareNewAgent { .. }
                | LoroActionStep::ReuseWarmAgent { .. }
                | LoroActionStep::RetireAgent { .. }
                | LoroActionStep::DetachAgentBackgroundCleanup { .. }
                | LoroActionStep::PublishRunningPresence { .. }
                | LoroActionStep::StartAgentPrompt { .. }
                | LoroActionStep::AppendAssistantOutput { .. }
                | LoroActionStep::AppendAssistantThought { .. }
                | LoroActionStep::PublishPermissionPrompt
                | LoroActionStep::ForwardPermissionReply { .. }
                | LoroActionStep::CancelPendingPermission { .. }
                | LoroActionStep::InterruptAgent
                | LoroActionStep::BeginSettling { .. }
                | LoroActionStep::FinalizeTurn { .. } => {}
            }
        }
        Ok(verdict)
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
            return handle_empty_targets_cancel(
                &self.seen_cancel_markers,
                &self.deps,
                workspace_id,
                session_id,
                target_turn_id,
                pause_inbox,
                marker.as_deref(),
            );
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
                let SlotCancelPrecheck::Proceed { was_cancelling } = precheck_slot_cancel(
                    &mut guard,
                    &self.seen_cancel_markers,
                    &ctx,
                    &mut paused_workspaces,
                ) else {
                    continue;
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
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    if outcome == TurnOutcome::Canceled {
                        sink.persist_user_turn_outcome(&turn_id, "canceled", true)
                            .await;
                        sink.end_assistant_turn(&turn_id, aid, now_ms, None).await;
                        sink.set_idle_meta_and_presence(now_ms, true).await;
                        slot.lock().resolve_cancel_waiters();
                    } else {
                        let msg = match &reason {
                            TurnTerminalReason::AgentFailed { code } => code.as_str(),
                            _ => "Turn cancelled before start",
                        };
                        self.finish_simple_failure(&turn_id, aid, msg, slot, sink)
                            .await;
                    }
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

    pub(crate) async fn archive_session(&self, workspace_id: &WorkspaceId, session_id: &str) {
        self.clear_all_rpc_pending_turns(&workspace_id.0, session_id);
        let slot_opt = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned();
        if let Some(slot) = slot_opt {
            let (is_roost, port) = {
                let mut guard = slot.lock();
                guard.turn_cancel.cancel();
                guard.resolve_cancel_waiters();
                guard.drain_wake.notify_one();
                guard.resolved_workdir = None;
                (
                    guard.is_roost,
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                )
            };
            let actions = self.step_slot(
                &slot,
                session_id,
                KernelEvent::ArchiveRequested,
                "archive_requested",
            );
            SessionSlot::stop_idle_pump(&slot).await;
            let sink = self.history_sink_for(workspace_id, session_id, is_roost);
            self.execute_cancel_action_sequence(
                workspace_id,
                session_id,
                &slot,
                &sink,
                port.as_ref(),
                actions,
            )
            .await;
            let drain_wait =
                self.cancel_drain_timeout + self.settling_timeout + Duration::from_secs(2);
            wait_for_slot_drain_finish(&slot, drain_wait).await;
            {
                let mut guard = slot.lock();
                guard.resolved_workdir = None;
                // TS preserves session worktrees on archive (deferred to grace-window GC);
                // drop the lease handle without calling `release_worktree`.
                drop(guard.worktree_lease.take());
            }
            evict_slot_if_same(&self.slots, workspace_id, session_id, &slot);
        }
        self.push_presence(&workspace_id.0, session_id, None);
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

    pub(crate) async fn shutdown(&self) {
        self.shutdown_token.cancel();
        let slots: Vec<(WorkspaceId, String, Arc<Mutex<SessionSlot>>)> = {
            let map = self.slots.lock();
            map.iter()
                .map(|((ws, sid), s)| (WorkspaceId(ws.clone()), sid.clone(), Arc::clone(s)))
                .collect()
        };
        let mut terminate_tasks = Vec::new();
        for (_, sid, slot) in slots {
            let actions = self.step_slot(&slot, &sid, KernelEvent::ShutdownRequested, "shutdown");
            let mut guard = slot.lock();
            if let Some(pump) = guard.idle_pump.take() {
                pump.stop_notify.notify_one();
                pump.join.abort();
            }
            guard.turn_cancel.cancel();
            guard.resolve_cancel_waiters();
            guard.drain_wake.notify_one();
            let _retired = actions
                .iter()
                .any(|a| matches!(a, KernelAction::RetireAgent { .. }));
            let warm = guard.warm.take();
            drop(guard);
            if let Some(w) = warm {
                w.active_generation.store(0, Ordering::SeqCst);
                let port = w.port;
                terminate_tasks.push(tokio::task::spawn_blocking(move || {
                    port.terminate()
                        .log_debug_if_err("loro_runner.shutdown_terminate");
                }));
            }
        }
        drop(join_all(terminate_tasks).await);
    }

    /// Run recovery on the same serialized drain that will consume the next input.
    /// Metadata and history can arrive separately after a restart.
    async fn reconcile_session_startup_processing(
        &self,
        workspace_id: &WorkspaceId,
        meta: &LoroMetaSessionInfo,
    ) {
        let Some(turn_id) = meta.processing_user_msg_id.as_deref() else {
            return;
        };
        let key = (workspace_id.0.clone(), meta.session_id.clone());
        if self.startup_recovered_sessions.lock().contains(&key) {
            return;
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
        }
    }

    async fn handle_room_changed(&self, workspace_id: WorkspaceId, room: DataPlaneRoom) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let mid = self.deps.machine_id.0.clone();
        match room {
            DataPlaneRoom::FlockDoc { flock_doc_id } => {
                let expected_mf = format!("{}:mf:{mid}", workspace_id.0);
                let expected_wf = format!("{}:wf:workspace", workspace_id.0);
                if flock_doc_id == expected_mf {
                    let discarded = dp_discard_legacy_flock_commands(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        mid,
                    )
                    .await;
                    if discarded > 0 {
                        self.notify_room(
                            &workspace_id.0,
                            DataPlaneRoom::FlockDoc {
                                flock_doc_id: expected_mf,
                            },
                        );
                    }
                    process_delete_local_project_commands(self, &workspace_id).await;
                } else if flock_doc_id == expected_wf {
                    process_delete_local_project_commands(self, &workspace_id).await;
                }
            }
            DataPlaneRoom::Meta => {
                let meta_lock = self.meta_lifecycle.lock_for(&workspace_id.0);
                let _meta_guard = meta_lock.lock().await;
                if self.shutdown_token.is_cancelled() {
                    return;
                }
                if self
                    .meta_lifecycle
                    .take_legacy_discard_token(&workspace_id.0)
                {
                    let discarded = dp_discard_legacy_flock_commands(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        mid.clone(),
                    )
                    .await;
                    if discarded > 0 {
                        self.notify_room(
                            &workspace_id.0,
                            DataPlaneRoom::FlockDoc {
                                flock_doc_id: format!("{}:mf:{mid}", workspace_id.0),
                            },
                        );
                    }
                }
                let Ok(sessions) = dp_list_machine_sessions_checked(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    mid.clone(),
                )
                .await
                else {
                    return;
                };

                let owned_ids: BTreeSet<&str> =
                    sessions.iter().map(|s| s.session_id.as_str()).collect();
                for sid in workspace_slot_session_ids(&self.slots, &workspace_id) {
                    if owned_ids.contains(sid.as_str()) {
                        continue;
                    }
                    let meta_res = dp_read_session_meta_entry(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        sid.clone(),
                    )
                    .await;
                    let should_release = match meta_res {
                        Ok(None) => true,
                        Ok(Some(info)) => info.machine_id != mid || info.is_archived,
                        Err(_) => false,
                    };
                    if should_release {
                        self.archive_session(&workspace_id, &sid).await;
                    }
                }

                for info in sessions {
                    if info.is_archived {
                        self.archive_session(&workspace_id, &info.session_id).await;
                        continue;
                    }
                    if let Some(tombstones) = self.archived_sessions.read().as_ref() {
                        clear_archive_tombstone(tombstones, &workspace_id, &info.session_id);
                    }
                    evict_archived_idle_slot(&self.slots, &workspace_id, &info.session_id);
                    if let Some(cancel_marker) = info
                        .last_canceled_turn
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let res = resolve_meta_cancel_async(
                            Arc::clone(&self.data_plane),
                            workspace_id.clone(),
                            info.session_id.clone(),
                            cancel_marker,
                        )
                        .await;
                        self.apply_resolved_doc_cancel(&workspace_id, &info.session_id, res)
                            .await;
                    }
                    let needs_check = (info.latest_user_msg_id.is_some()
                        && info.latest_user_msg_id != info.last_handled_user_msg_id)
                        || info.processing_user_msg_id.is_some()
                        || info.message_queue_updated_at.is_some()
                        || self.has_rpc_pending_turn(&workspace_id.0, &info.session_id);
                    if needs_check {
                        self.schedule_session_drain(workspace_id.clone(), info.session_id.clone());
                    }
                }
                drop(_meta_guard);
                process_delete_local_project_commands(self, &workspace_id).await;
            }
            DataPlaneRoom::Doc { doc_id } => {
                let Some(session_id) = doc_id.strip_prefix("session-").map(ToOwned::to_owned)
                else {
                    return;
                };
                if let Ok(Some(meta)) = dp_read_session_meta_entry(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    session_id.clone(),
                )
                .await
                {
                    if meta.is_archived {
                        self.archive_session(&workspace_id, &session_id).await;
                        return;
                    }
                    if meta.machine_id != mid {
                        return;
                    }
                }
                if let Some(ctrl) = dp_read_session_control(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    session_id.clone(),
                )
                .await
                {
                    if let Some(slot) = self
                        .slots
                        .lock()
                        .get(&(workspace_id.0.clone(), session_id.clone()))
                        .cloned()
                    {
                        slot.lock().queued_inputs = ctrl.queued_count;
                    }
                    let res = resolve_doc_cancel_async(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        session_id.clone(),
                        mid.clone(),
                        &ctrl,
                    )
                    .await;
                    self.apply_resolved_doc_cancel(&workspace_id, &session_id, res)
                        .await;
                }
                self.check_permission_replies(&workspace_id, &session_id)
                    .await;
                self.schedule_session_drain(workspace_id, session_id);
            }
        }
    }

    async fn check_permission_replies(&self, workspace_id: &WorkspaceId, session_id: &str) {
        let (owners, is_roost) = {
            let slots = self.slots.lock();
            let Some(slot) = slots.get(&(workspace_id.0.clone(), session_id.to_string())) else {
                return;
            };
            let guard = slot.lock();
            let SessionPhase::Running(running) = &guard.state.phase else {
                return;
            };
            let owners: BTreeSet<_> = running
                .pending_permissions
                .keys()
                .filter_map(|request_id| guard.pending_perm_meta.get(request_id))
                .filter(|meta| meta.owner.generation == running.generation)
                .map(|meta| meta.owner.clone())
                .collect();
            if owners.is_empty() {
                return;
            }
            (owners, guard.is_roost)
        };
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        for owner in owners {
            for (tool, decision) in sink.permission_replies(&owner).await {
                self.apply_permission_reply(
                    workspace_id,
                    session_id,
                    &decision,
                    Some((&owner, &tool)),
                )
                .await;
            }
        }
    }

    async fn apply_resolved_doc_cancel(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        res: DocCancelResolution,
    ) {
        if let DocCancelResolution::Apply(resolved) = res {
            let _outcome = self
                .apply_cancel_event_targeted(
                    workspace_id,
                    session_id,
                    resolved.target_turn_id.as_deref(),
                    resolved.pause_inbox,
                    Some(resolved.marker),
                    false,
                )
                .await;
        }
    }

    fn schedule_session_drain(&self, workspace_id: WorkspaceId, session_id: String) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let existing_archived = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.clone()))
            .and_then(|slot| {
                let mut guard = slot.lock();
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
                        info.machine_id == self.deps.machine_id.0 && !info.is_archived
                    });
                if !restored {
                    return;
                }
                evict_archived_idle_slot(&self.slots, &workspace_id, &session_id);
            }
            None => {}
        }

        let slot = self.slot_for(&workspace_id, &session_id);
        let should_spawn = {
            let mut guard = slot.lock();
            if guard.state.is_archived() || self.shutdown_token.is_cancelled() {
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
        if !should_spawn {
            return;
        }
        let runner = self.clone();
        tokio::spawn(async move {
            runner
                .drain_session_loop(workspace_id, session_id, slot)
                .await;
        });
    }

    async fn finish_archived_drain_and_reschedule(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        rescan_requested: bool,
    ) {
        evict_slot_if_same(&self.slots, workspace_id, session_id, slot);
        if rescan_requested && !self.shutdown_token.is_cancelled() {
            let restored = dp_read_session_meta_entry(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                session_id.to_string(),
            )
            .await
            .ok()
            .flatten()
            .is_some_and(|info| info.machine_id == self.deps.machine_id.0 && !info.is_archived);
            if restored {
                self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
            }
        }
    }

    async fn drain_session_loop(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        slot: Arc<Mutex<SessionSlot>>,
    ) {
        let mut drain_guard = DrainActiveGuard {
            slot: Arc::clone(&slot),
            armed: true,
        };
        let mut skip_auto_promote = false;
        loop {
            if self.shutdown_token.is_cancelled() {
                break;
            }
            slot.lock().drain_rescan_requested = false;
            let Some(meta) = self
                .lookup_owned_session_meta(&workspace_id, &session_id)
                .await
            else {
                break;
            };
            if meta.is_archived || self.shutdown_token.is_cancelled() {
                break;
            }

            let is_roost = meta.history_backend.as_deref() == Some("roost");
            slot.lock().is_roost = is_roost;
            self.reconcile_session_startup_processing(&workspace_id, &meta)
                .await;

            if self.shutdown_token.is_cancelled() {
                break;
            }
            let pending = dp_read_pending_turns(
                Arc::clone(&self.data_plane),
                workspace_id.clone(),
                session_id.clone(),
            )
            .await;

            let next_turn = if let Some(turn) = pending.into_iter().next() {
                self.remove_rpc_pending_turn(&workspace_id.0, &session_id, &turn.turn_id);
                Some(turn)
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
                if self.shutdown_token.is_cancelled() || guard.state.is_archived() {
                    let archived = guard.state.is_archived();
                    let rescan = std::mem::take(&mut guard.drain_rescan_requested);
                    guard.set_drain_active(false);
                    drain_guard.armed = false;
                    (false, archived, rescan)
                } else {
                    let more_pending = guard.drain_rescan_requested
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
            let archived = guard.state.is_archived();
            let rescan = std::mem::take(&mut guard.drain_rescan_requested);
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
        if slot.lock().state.is_archived() || self.shutdown_token.is_cancelled() {
            return;
        }

        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let turn_id = turn.turn_id.clone();
        let assistant_id = format!("assistant-{turn_id}");
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        let workspace_encrypted = self.is_workspace_encrypted(workspace_id);
        let Some(prepared) = prepare_loro_turn_start(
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
        else {
            return;
        };
        let (cfg, cwd, fingerprint) = (prepared.cfg, prepared.cwd, prepared.fingerprint);
        if slot.lock().state.is_archived() || self.shutdown_token.is_cancelled() {
            return;
        }
        let switching_agent = is_switching_agent_config(meta, &turn, &cfg);

        let external_mcp_mounts = if workspace_encrypted && !turn.mcp_server_ids.is_empty() {
            // The synced turn projection does not carry a verified intent binding these IDs.
            lody_telemetry::tracing::warn!(
                session_id,
                "skipping external MCP selection without a verified encrypted turn intent"
            );
            Vec::new()
        } else {
            resolve_external_mcp(
                Some(Arc::clone(&self.data_plane)),
                workspace_id,
                &SessionId(session_id.to_owned()),
                turn.mcp_server_ids.clone(),
            )
            .await
        };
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

        let started_ms = self.deps.clock.now_epoch_ms().as_u64();
        let started_iso = self.deps.clock.now_iso_utc();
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
        cwd: &Path,
        fingerprint: &str,
        external_mcp_mounts: &[McpServerMount],
        mcp_selection_digest: &str,
        workspace_encrypted: bool,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        mut actions: VecDeque<KernelAction>,
    ) {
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
                        let turn_cancel = slot.lock().turn_cancel.clone();
                        let shutdown_token = self.shutdown_token.clone();
                        let runner_clone = self.clone();
                        let ws_owned = workspace_id.clone();
                        let sid_owned = session_id.to_string();
                        let cfg_owned = cfg.clone();
                        let cwd_owned = cwd.to_path_buf();
                        let fp_owned = fingerprint.to_string();
                        let external_mcp_mounts = external_mcp_mounts.to_vec();
                        let mcp_selection_digest = mcp_selection_digest.to_owned();
                        let resume_owned = (!switching_agent)
                            .then(|| meta.acp_session_id.clone())
                            .flatten();
                        let slot_owned = Arc::clone(slot);
                        let mut spawn_task = tokio::spawn(async move {
                            spawn_and_install_warm_agent(WarmAgentSpawnRequest {
                                deps: &runner_clone.deps,
                                mcp_endpoint: &runner_clone.mcp_endpoint,
                                mcp_stdio_mount_builder: runner_clone
                                    .mcp_stdio_mount_builder
                                    .as_ref(),
                                warm_agent_seq: &runner_clone.warm_agent_seq,
                                shutdown_token: &runner_clone.shutdown_token,
                                workspace_id: &ws_owned,
                                session_id: &sid_owned,
                                cfg: &cfg_owned,
                                cwd: &cwd_owned,
                                fingerprint: &fp_owned,
                                external_mcp_mounts: &external_mcp_mounts,
                                mcp_selection_digest: &mcp_selection_digest,
                                resume_session_id: resume_owned.as_deref(),
                                generation,
                                slot: &slot_owned,
                            })
                            .await
                        });
                        let spawn_res = tokio::select! {
                            biased;
                            _ = turn_cancel.cancelled() => {
                                return;
                            }
                            _ = shutdown_token.cancelled() => {
                                return;
                            }
                            res = &mut spawn_task => {
                                match res {
                                    Ok(inner) => inner,
                                    Err(err) => Err(err.to_string()),
                                }
                            }
                        };
                        match spawn_res {
                            Ok(handle) => {
                                let still_preparing = matches!(
                                    &slot.lock().state.phase,
                                    SessionPhase::Preparing { generation: g, .. } if *g == generation
                                );
                                if !still_preparing {
                                    self.drop_warm_agent(slot).await;
                                } else {
                                    active_events_rx =
                                        slot.lock().warm.as_ref().map(|w| Arc::clone(&w.events_rx));
                                    actions.extend(self.step_slot(
                                        slot,
                                        session_id,
                                        KernelEvent::AgentPrepared {
                                            generation,
                                            agent: handle,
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
                    }
                    LoroActionStep::StartAgentPrompt { generation } => {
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
                        match dispatch_loro_prompt_to_port(
                            port,
                            &self.attachments,
                            sink,
                            meta,
                            turn,
                            slot,
                            generation,
                            workspace_encrypted,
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
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        if outcome == TurnOutcome::Canceled {
                            sink.persist_user_turn_outcome(&tid, "canceled", true).await;
                            sink.end_assistant_turn(&tid, assistant_id, now_ms, None)
                                .await;
                            sink.set_idle_meta_and_presence(now_ms, true).await;
                            slot.lock().resolve_cancel_waiters();
                        } else {
                            let msg = match &reason {
                                TurnTerminalReason::AgentFailed { code } => code.as_str(),
                                _ => "Turn failed before start",
                            };
                            self.finish_simple_failure(&tid, assistant_id, msg, slot, sink)
                                .await;
                        }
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
                if slot.lock().state.is_archived() {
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
                            if slot.lock().state.is_archived() {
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
        let still_settling_this_gen = matches!(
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

        drop(
            run_finalization_pipeline(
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
            .await,
        );
    }

    async fn finish_simple_failure(
        &self,
        turn_id: &str,
        assistant_id: &str,
        msg: &str,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
    ) {
        finish_loro_simple_failure(sink, &self.deps.clock, turn_id, assistant_id, msg).await;
        slot.lock().resolve_cancel_waiters();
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
