use crate::actor::extract_auto_resolve_at_ms;
use crate::finalize_runner::{
    FinalizationHooks, FinalizationRunnerInput, FinalizationStageBudgets,
    run_finalization_pipeline, trace_kernel_step,
};
use crate::kernel_action_exec::{
    DispatchPromptOutcome, DrainActiveGuard, IdlePumpHandle, LoroActionStep, LoroPendingExit,
    LoroTurnLoopExit, PersistentAcpSink, RunningAcpEventStep, SessionSlot, TaggedAcpEvent,
    WarmLoroAgent, build_live_status_from_slot, cancel_pending_permissions_for_settling,
    compute_pending_exit, dispatch_loro_prompt_to_port, dp_drain_flock_commands,
    dp_list_machine_sessions, dp_lookup_owned_session_meta, dp_promote_first_queued,
    dp_read_pending_turns, dp_read_session_control, dp_roost_read_raw_entries, drain_loro_acp_turn,
    execute_or_classify_loro_action, forward_loro_permission_reply, is_turn_scoped_acp_event,
    launch_loro_acp_session_port, map_idle_acp_event_to_kernel, terminate_port_blocking,
    translate_running_acp_event,
};
use crate::mcp_mounts::{build_session_mcp_mounts, external_mcp_digest, resolve_external_mcp};
use crate::session_history_sink::{
    DiffCaptureScopeFallback, DrainAllPermMeta as _, LoroHistorySink, PendingPermMeta,
    PermissionPromptInput, RoostMutatedCallback, STREAM_FLUSH_BYTES, SessionHistorySink,
    active_turn_id, build_loro_adapter_fingerprint, cancel_pending_permission_sink,
    extract_roost_resolved_permissions, finish_loro_simple_failure, flush_text_thought_buffers,
    is_switching_agent_config, publish_running_presence_for_slot,
    reconcile_loro_session_startup_processing, resolve_loro_session_cwd,
    resolve_loro_turn_config_for_start, settle_gen_or,
};
use crate::{DaemonDependencies, McpStdioMountBuilder};
use futures_util::future::join_all;
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{
    FinalizationContext, FrozenTurnInvocation, Generation, KernelAction, KernelEvent, SessionPhase,
    SteerOutcome, TurnOutcome, TurnSourceKind, TurnTerminalReason, WarmAgentHandle, step,
};
use lody_ports::{
    AcpEventSink, AcpSessionPort, AgentConfigRecord, DataPlanePushSink, DataPlaneRoom,
    DataPlaneSyncPort, LoroMetaSessionInfo, LoroPendingUserTurn, McpServerMount,
    PermissionDecision, PortError, PortErrorKind, PortResult, SessionAttachmentPort, SessionId,
    SessionLiveStatus, SteerVerdict, WorkspaceId, WorkspaceSecurityMode,
};
use lody_telemetry::{
    ParityTraceEvent, ResultObserveExt as _, emit_parity_event, session_turn_span,
};
use parking_lot::{Mutex, RwLock};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio_util::sync::CancellationToken;

const STREAM_FLUSH_INTERVAL: Duration = Duration::from_millis(45);

type SessionSlotMap = BTreeMap<(String, String), Arc<Mutex<SessionSlot>>>;
type RpcPendingTurnMap = BTreeMap<(String, String), Vec<LoroPendingUserTurn>>;

#[derive(Clone)]
pub(crate) struct LoroSessionRunner {
    deps: Arc<DaemonDependencies>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    attachments: Arc<dyn SessionAttachmentPort>,
    push_sink: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    roost_mutated: Arc<RwLock<Option<RoostMutatedCallback>>>,
    mcp_endpoint: Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    mcp_stdio_mount_builder: Option<Arc<McpStdioMountBuilder>>,
    settling_timeout: Duration,
    permission_timeout: Arc<RwLock<Duration>>,
    cancel_drain_timeout: Duration,
    slots: Arc<Mutex<SessionSlotMap>>,
    rpc_pending_turns: Arc<Mutex<RpcPendingTurnMap>>,
    startup_recovered_sessions: Arc<Mutex<BTreeSet<(String, String)>>>,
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
            settling_timeout,
            permission_timeout: Arc::new(RwLock::new(permission_timeout)),
            cancel_drain_timeout,
            slots: Arc::new(Mutex::new(BTreeMap::new())),
            rpc_pending_turns: Arc::new(Mutex::new(BTreeMap::new())),
            startup_recovered_sessions: Arc::new(Mutex::new(BTreeSet::new())),
            warm_agent_seq: Arc::new(AtomicU64::new(1)),
            shutdown_token: CancellationToken::new(),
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
        }
    }

    fn step_slot(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        session_id: &str,
        event: KernelEvent,
        stage: &'static str,
    ) -> Vec<KernelAction> {
        let started_mono = self.deps.clock.now_monotonic_ms().as_u64();
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let mut guard = slot.lock();
        guard.state.permission_timeout_ms = self.current_permission_timeout_ms();
        guard.state.last_observed_clock_ms = now_ms;
        let phase_before = guard.state.phase.name();
        let turn_id_before = active_turn_id(&guard.state).map(ToOwned::to_owned);
        let state_snapshot = guard.state.clone();
        let (next_state, actions) = step(state_snapshot, event);
        let phase_after = next_state.phase.name();
        let turn_id_after = active_turn_id(&next_state).map(ToOwned::to_owned);
        guard.state = next_state;
        let duration_ms = self
            .deps
            .clock
            .now_monotonic_ms()
            .as_u64()
            .saturating_sub(started_mono);
        trace_kernel_step(
            session_id,
            turn_id_before.as_deref().or(turn_id_after.as_deref()),
            phase_before,
            phase_after,
            stage,
            if actions.is_empty() { "noop" } else { "step" },
            duration_ms,
        );
        actions
    }

    fn remove_rpc_pending_turn(&self, workspace_id: &str, session_id: &str, turn_id: &str) {
        let mut map = self.rpc_pending_turns.lock();
        let key = (workspace_id.to_string(), session_id.to_string());
        if let Some(list) = map.get_mut(&key) {
            list.retain(|t| t.turn_id != turn_id);
            if list.is_empty() {
                map.remove(&key);
            }
        }
    }

    fn take_next_rpc_pending_turn(
        &self,
        workspace_id: &str,
        session_id: &str,
        last_handled: Option<&str>,
    ) -> Option<LoroPendingUserTurn> {
        let mut map = self.rpc_pending_turns.lock();
        let key = (workspace_id.to_string(), session_id.to_string());
        let list = map.get_mut(&key)?;
        while !list.is_empty() {
            let next = list.remove(0);
            if last_handled == Some(next.turn_id.as_str()) {
                continue;
            }
            if list.is_empty() {
                map.remove(&key);
            }
            return Some(next);
        }
        map.remove(&key);
        None
    }

    fn has_rpc_pending_turn(&self, workspace_id: &str, session_id: &str) -> bool {
        self.rpc_pending_turns
            .lock()
            .get(&(workspace_id.to_string(), session_id.to_string()))
            .is_some_and(|list| !list.is_empty())
    }

    pub(crate) fn offer_rpc_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn: LoroPendingUserTurn,
    ) -> String {
        if self.shutdown_token.is_cancelled() {
            return "not-owned".to_string();
        }
        if let Ok(Some(meta)) = self
            .data_plane
            .read_session_meta_entry(workspace_id, session_id)
        {
            if meta.machine_id != self.deps.machine_id.0 {
                return "not-owned".to_string();
            }
            if meta.is_archived
                || meta.last_handled_user_msg_id.as_deref() == Some(turn.turn_id.as_str())
            {
                return "already-terminal".to_string();
            }
        }
        let already_in_doc = self
            .data_plane
            .read_pending_loro_session_turns(workspace_id, session_id)
            .ok()
            .is_some_and(|turns| turns.iter().any(|t| t.turn_id == turn.turn_id));
        let already_in_rpc = {
            let mut map = self.rpc_pending_turns.lock();
            let list = map
                .entry((workspace_id.0.clone(), session_id.to_string()))
                .or_default();
            if list.iter().any(|t| t.turn_id == turn.turn_id) {
                true
            } else {
                if !already_in_doc {
                    list.push(turn);
                }
                false
            }
        };
        self.schedule_session_drain(workspace_id.clone(), session_id.to_string());
        if already_in_doc || already_in_rpc {
            "duplicate".to_string()
        } else {
            "accepted".to_string()
        }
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

    pub(crate) async fn cancel_session(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        pause_inbox: bool,
    ) -> bool {
        self.apply_cancel_event(workspace_id, session_id, pause_inbox, None, true)
            .await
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

    async fn apply_cancel_event(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        pause_inbox: bool,
        marker: Option<String>,
        wait_for_release: bool,
    ) -> bool {
        let targets = self.existing_targets(workspace_id, session_id);
        let mut any = false;
        let mut waiters = Vec::new();
        for (ws, slot) in targets {
            let (actions, is_roost, wake, port, waiter_opt) = {
                let mut guard = slot.lock();
                if !guard.state.is_busy() && guard.warm.is_none() {
                    continue;
                }
                let started_mono = self.deps.clock.now_monotonic_ms().as_u64();
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                let phase_before = guard.state.phase.name();
                let turn_before = active_turn_id(&guard.state).map(ToOwned::to_owned);
                guard.state.last_observed_clock_ms = now_ms;
                let state_snapshot = guard.state.clone();
                let (next_state, actions) = step(
                    state_snapshot,
                    KernelEvent::CancelRequested {
                        pause_inbox,
                        marker: marker.clone(),
                    },
                );
                let phase_after = next_state.phase.name();
                guard.state = next_state;
                let duration_ms = self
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
                    duration_ms,
                );
                if actions.is_empty() {
                    continue;
                }
                any = true;
                guard.interrupt_cancel = !pause_inbox;
                guard.turn_cancel.cancel();
                let waiter = if wait_for_release && guard.state.is_busy() {
                    let (tx, rx) = oneshot::channel();
                    guard.cancel_waiters.push(tx);
                    Some(rx)
                } else {
                    None
                };
                (
                    actions,
                    guard.is_roost,
                    Arc::clone(&guard.drain_wake),
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    waiter,
                )
            };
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
            wake.notify_one();
            if let Some(rx) = waiter_opt {
                waiters.push(rx);
            }
        }
        if wait_for_release {
            let max_wait =
                self.cancel_drain_timeout + self.settling_timeout + Duration::from_secs(2);
            for rx in waiters {
                drop(tokio::time::timeout(max_wait, rx).await);
            }
        }
        any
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
        let targets = self.existing_targets(workspace_id, session_id);
        for (ws, slot) in targets {
            let actions = self.step_slot(
                &slot,
                session_id,
                KernelEvent::UserRepliedPermission {
                    request_id: decision.request_id.clone(),
                    selected_option_id: decision.selected_option_id.clone(),
                    cancelled: decision.cancelled,
                },
                "user_replied_permission",
            );
            if actions.is_empty() {
                continue;
            }
            let (is_roost, port, active_tid) = {
                let guard = slot.lock();
                (
                    guard.is_roost,
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    active_turn_id(&guard.state).map(ToOwned::to_owned),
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
                            &slot,
                            port.as_ref(),
                            &ws,
                            session_id,
                            active_tid.as_deref(),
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
        let slot = self.slot_for(workspace_id, session_id);
        let (is_roost, port) = {
            let mut guard = slot.lock();
            guard.turn_cancel.cancel();
            guard.resolve_cancel_waiters();
            guard.drain_wake.notify_one();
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
        SessionSlot::stop_idle_pump_from_slot(&slot).await;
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

    #[cfg(test)]
    pub(crate) async fn reconcile_workspace_startup_processing(&self, workspace_id: &WorkspaceId) {
        let mid = self.deps.machine_id.0.clone();
        let dp = Arc::clone(&self.data_plane);
        let ws_clone = workspace_id.clone();
        let sessions = tokio::task::spawn_blocking(move || {
            dp.list_machine_sessions_needing_dispatch(&ws_clone, &mid)
        })
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();

        for info in sessions {
            if info.is_archived {
                continue;
            }
            let is_roost = info.history_backend.as_deref() == Some("roost");
            self.reconcile_session_startup_processing(workspace_id, &info.session_id, is_roost)
                .await;
        }
    }

    async fn reconcile_session_startup_processing(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
    ) {
        let key = (workspace_id.0.clone(), session_id.to_string());
        {
            let mut seen = self.startup_recovered_sessions.lock();
            if !seen.insert(key) {
                return;
            }
        }
        // Never rewrite turns if an active turn is already running on this slot.
        if let Some(slot) = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            && slot.lock().state.is_busy()
        {
            return;
        }
        let workspace_encrypted = self.is_workspace_encrypted(workspace_id);
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        reconcile_loro_session_startup_processing(&sink, workspace_encrypted).await;
    }

    async fn handle_room_changed(&self, workspace_id: WorkspaceId, room: DataPlaneRoom) {
        if self.shutdown_token.is_cancelled() {
            return;
        }
        let mid = self.deps.machine_id.0.clone();
        match room {
            DataPlaneRoom::FlockDoc { flock_doc_id } => {
                let expected = format!("{}:mf:{mid}", workspace_id.0);
                if flock_doc_id != expected {
                    return;
                }
                let cmds = dp_drain_flock_commands(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    mid.clone(),
                )
                .await;
                if !cmds.is_empty() {
                    for cmd in cmds {
                        let sid = match cmd {
                            lody_ports::MachineFlockSessionCommand::Archive { session_id }
                            | lody_ports::MachineFlockSessionCommand::Delete { session_id } => {
                                session_id
                            }
                        };
                        self.archive_session(&workspace_id, &sid).await;
                    }
                    self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
                    self.notify_room(
                        &workspace_id.0,
                        DataPlaneRoom::FlockDoc {
                            flock_doc_id: expected,
                        },
                    );
                }
            }
            DataPlaneRoom::Meta => {
                let sessions = dp_list_machine_sessions(
                    Arc::clone(&self.data_plane),
                    workspace_id.clone(),
                    mid.clone(),
                )
                .await;

                for info in sessions {
                    if info.is_archived {
                        self.archive_session(&workspace_id, &info.session_id).await;
                        continue;
                    }
                    let is_roost = info.history_backend.as_deref() == Some("roost");
                    self.reconcile_session_startup_processing(
                        &workspace_id,
                        &info.session_id,
                        is_roost,
                    )
                    .await;
                    if let Some(cancel_marker) = &info.last_canceled_turn {
                        self.maybe_apply_cancel_marker(
                            &workspace_id,
                            &info.session_id,
                            cancel_marker,
                            true,
                        )
                        .await;
                    }
                    let needs_check = (info.latest_user_msg_id.is_some()
                        && info.latest_user_msg_id != info.last_handled_user_msg_id)
                        || info.message_queue_updated_at.is_some()
                        || self.has_rpc_pending_turn(&workspace_id.0, &info.session_id);
                    if needs_check {
                        self.schedule_session_drain(workspace_id.clone(), info.session_id.clone());
                    }
                }
            }
            DataPlaneRoom::Doc { doc_id } => {
                let Some(session_id) = doc_id.strip_prefix("session-").map(ToOwned::to_owned)
                else {
                    return;
                };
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
                    if let Some(cancel_id) = ctrl.cancel_request_id {
                        let pause_inbox = ctrl.cancel_pause_inbox.unwrap_or(true);
                        self.maybe_apply_cancel_marker(
                            &workspace_id,
                            &session_id,
                            &cancel_id,
                            pause_inbox,
                        )
                        .await;
                    }
                    for (req_id, outcome) in ctrl.resolved_permissions {
                        self.maybe_forward_doc_resolved_permission(
                            &workspace_id,
                            &session_id,
                            &req_id,
                            &outcome,
                        )
                        .await;
                    }
                }

                // Also inspect Roost raw entries for resolved permissions when running with Roost history.
                let is_roost = self
                    .slots
                    .lock()
                    .get(&(workspace_id.0.clone(), session_id.clone()))
                    .is_some_and(|s| s.lock().is_roost);
                if is_roost
                    && let Some(entries) = dp_roost_read_raw_entries(
                        Arc::clone(&self.data_plane),
                        workspace_id.clone(),
                        session_id.clone(),
                    )
                    .await
                {
                    for (req_id, outcome) in extract_roost_resolved_permissions(&entries) {
                        self.maybe_forward_doc_resolved_permission(
                            &workspace_id,
                            &session_id,
                            &req_id,
                            &outcome,
                        )
                        .await;
                    }
                }

                self.schedule_session_drain(workspace_id, session_id);
            }
        }
    }

    async fn maybe_forward_doc_resolved_permission(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        req_id: &str,
        outcome: &Value,
    ) {
        let pending = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .is_some_and(|slot| slot.lock().state.has_pending_permission(req_id));
        if !pending {
            return;
        }
        let cancelled = outcome.get("outcome").and_then(Value::as_str) == Some("cancelled");
        let option_id = outcome
            .get("optionId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        self.reply_permission(
            workspace_id,
            session_id,
            &PermissionDecision {
                request_id: req_id.to_string(),
                selected_option_id: option_id,
                cancelled,
                notes: None,
            },
        )
        .await;
    }

    async fn maybe_apply_cancel_marker(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        marker: &str,
        pause_inbox: bool,
    ) {
        if marker.trim().is_empty() {
            return;
        }
        let has_active = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .is_some_and(|s| s.lock().state.is_busy());
        if !has_active {
            return;
        }
        self.apply_cancel_event(
            workspace_id,
            session_id,
            pause_inbox,
            Some(marker.to_string()),
            false,
        )
        .await;
    }

    fn schedule_session_drain(&self, workspace_id: WorkspaceId, session_id: String) {
        if self.shutdown_token.is_cancelled() {
            return;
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
                guard.drain_active = true;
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
            self.reconcile_session_startup_processing(&workspace_id, &session_id, is_roost)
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
                self.take_next_rpc_pending_turn(
                    &workspace_id.0,
                    &session_id,
                    meta.last_handled_user_msg_id.as_deref(),
                )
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
            let should_continue = {
                let mut guard = slot.lock();
                if self.shutdown_token.is_cancelled() || guard.state.is_archived() {
                    guard.drain_active = false;
                    drain_guard.armed = false;
                    return;
                }
                let more_pending = guard.drain_rescan_requested
                    || self
                        .data_plane
                        .read_pending_loro_session_turns(&workspace_id, &session_id)
                        .ok()
                        .is_some_and(|v| !v.is_empty())
                    || self.has_rpc_pending_turn(&workspace_id.0, &session_id);
                if more_pending {
                    guard.drain_rescan_requested = false;
                    true
                } else {
                    guard.drain_active = false;
                    drain_guard.armed = false;
                    false
                }
            };
            if should_continue {
                skip_auto_promote = false;
                continue;
            }
            return;
        }
        drop(drain_guard);
    }

    async fn promote_first_queued(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        is_roost: bool,
        slot: &Arc<Mutex<SessionSlot>>,
    ) -> bool {
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        let new_turn_id = slot.lock().state.promotion_allocator.next_turn_id(now_ms);
        let promoted = dp_promote_first_queued(
            Arc::clone(&self.data_plane),
            workspace_id.clone(),
            session_id.to_string(),
            is_roost,
            new_turn_id,
            self.deps.clock.now_iso_utc(),
        )
        .await;
        if let Some(promoted_id) = promoted {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                session_id = session_id,
                promoted_id = %promoted_id,
                "promoted queued inbox message"
            );
            {
                let mut guard = slot.lock();
                guard.queued_inputs = guard.queued_inputs.saturating_sub(1);
            }
            if is_roost && let Some(cb) = self.roost_mutated.read().clone() {
                cb(workspace_id, session_id);
            }
            let mut fields = BTreeMap::new();
            fields.insert("latestUserMsgId".to_string(), json!(promoted_id));
            self.data_plane
                .update_loro_session_meta_fields(workspace_id, session_id, &fields)
                .log_warn_if_err("loro_runner.promote_mq_update_meta");
            self.notify_room(
                &workspace_id.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{session_id}"),
                },
            );
            self.notify_room(&workspace_id.0, DataPlaneRoom::Meta);
            return true;
        }
        false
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
        SessionSlot::stop_idle_pump_from_slot(slot).await;

        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let turn_id = turn.turn_id.clone();
        let assistant_id = format!("assistant-{turn_id}");
        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        let Some(cfg) = resolve_loro_turn_config_for_start(
            &self.data_plane,
            &self.deps.machine_id.0,
            workspace_id,
            meta,
            &turn,
            &sink,
            &self.deps.clock,
            slot,
        )
        .await
        else {
            return;
        };
        let cwd = resolve_loro_session_cwd(
            &self.data_plane,
            &self.deps.machine_id.0,
            &self.deps.default_cwd,
            workspace_id,
            meta,
        )
        .await;
        let fingerprint = build_loro_adapter_fingerprint(&cfg, &cwd);
        let switching_agent = is_switching_agent_config(meta, &turn, &cfg);
        let workspace_encrypted = self.is_workspace_encrypted(workspace_id);

        {
            let mut guard = slot.lock();
            guard.turn_cancel = CancellationToken::new();
            guard.interrupt_cancel = false;
            guard.is_roost = is_roost;
            guard.pending_perm_meta.clear();
            guard.state.workspace_encrypted = workspace_encrypted;
            guard.state.has_worktree_or_project =
                meta.local_project_id.is_some() || meta.local_project_path.is_some();
            guard.sync_warm_for_turn(&cwd, turn.user_id.as_deref());
        }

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
                            runner_clone
                                .spawn_warm_agent(
                                    &ws_owned,
                                    &sid_owned,
                                    &cfg_owned,
                                    &cwd_owned,
                                    &fp_owned,
                                    external_mcp_mounts,
                                    mcp_selection_digest,
                                    resume_owned.as_deref(),
                                    generation,
                                    &slot_owned,
                                )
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
                            workspace_id,
                            session_id,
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
            let mut cancel_drain_deadline_ms: Option<u64> = None;

            let mut ev_rx = events_rx_arc.lock().await;
            let loop_exit = loop {
                if shutdown_token.is_cancelled() {
                    break LoroTurnLoopExit::Shutdown;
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

                {
                    let guard = slot.lock();
                    if guard.state.is_cancelling() && cancel_drain_deadline_ms.is_none() {
                        let now_mono = self.deps.clock.now_monotonic_ms().as_u64();
                        let drain_ms =
                            u64::try_from(self.cancel_drain_timeout.as_millis()).unwrap_or(5_000);
                        cancel_drain_deadline_ms = Some(now_mono.saturating_add(drain_ms));
                    }
                }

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
                        let Some(TaggedAcpEvent { generation: ev_gen, event: ev }) = maybe_ev else {
                            self.flush_text_thought(sink, turn_id, assistant_id, &mut thought_buf, &mut text_buf).await;
                            self.drop_warm_agent(slot).await;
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
                LoroTurnLoopExit::Shutdown => {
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
        match execute_or_classify_loro_action(
            sink,
            &self.deps.clock,
            Some(assistant_id),
            true,
            action,
        )
        .await
        {
            LoroActionStep::AppendAssistantOutput { turn_id, text } => {
                text_buf.push_str(&text);
                if text_buf.len() >= STREAM_FLUSH_BYTES {
                    let chunk = std::mem::take(text_buf);
                    sink.append_assistant_text(&turn_id, assistant_id, &chunk)
                        .await;
                }
            }
            LoroActionStep::AppendAssistantThought { turn_id, text } => {
                thought_buf.push_str(&text);
                if thought_buf.len() >= STREAM_FLUSH_BYTES {
                    let chunk = std::mem::take(thought_buf);
                    sink.append_assistant_thought(&turn_id, assistant_id, &chunk)
                        .await;
                }
            }
            LoroActionStep::CancelPendingPermission {
                turn_id,
                request_id,
            } => {
                let perm_meta = slot.lock().pending_perm_meta.remove(&request_id);
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                cancel_pending_permission_sink(
                    sink,
                    workspace_id,
                    session_id,
                    &turn_id,
                    assistant_id,
                    request_id,
                    perm_meta,
                    port,
                    now_ms,
                )
                .await;
            }
            LoroActionStep::PublishRunningPresence { reason } => {
                publish_running_presence_for_slot(sink, &self.deps.clock, slot, reason, None).await;
            }
            LoroActionStep::RetireAgent { agent_instance_id } => {
                self.retire_warm_agent(slot, Some(&agent_instance_id)).await;
            }
            LoroActionStep::DetachAgentBackgroundCleanup { agent_instance_id } => {
                self.detach_warm_agent_background(slot, &agent_instance_id);
            }
            LoroActionStep::Done
            | LoroActionStep::PrepareNewAgent { .. }
            | LoroActionStep::ReuseWarmAgent { .. }
            | LoroActionStep::StartAgentPrompt { .. }
            | LoroActionStep::PublishPermissionPrompt
            | LoroActionStep::ForwardPermissionReply { .. }
            | LoroActionStep::SendAgentSteer { .. }
            | LoroActionStep::SteerRejected { .. }
            | LoroActionStep::InterruptAgent
            | LoroActionStep::BeginSettling { .. }
            | LoroActionStep::FinalizeTurn { .. } => {}
        }
    }

    async fn execute_background_or_config_action(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        action: &KernelAction,
    ) {
        match execute_or_classify_loro_action(sink, &self.deps.clock, None, false, action.clone())
            .await
        {
            LoroActionStep::RetireAgent { agent_instance_id } => {
                self.retire_warm_agent(slot, Some(&agent_instance_id)).await;
            }
            LoroActionStep::DetachAgentBackgroundCleanup { agent_instance_id } => {
                self.detach_warm_agent_background(slot, &agent_instance_id);
            }
            LoroActionStep::PublishRunningPresence { reason } => {
                publish_running_presence_for_slot(sink, &self.deps.clock, slot, reason, None).await;
            }
            LoroActionStep::Done
            | LoroActionStep::PrepareNewAgent { .. }
            | LoroActionStep::ReuseWarmAgent { .. }
            | LoroActionStep::StartAgentPrompt { .. }
            | LoroActionStep::AppendAssistantOutput { .. }
            | LoroActionStep::AppendAssistantThought { .. }
            | LoroActionStep::PublishPermissionPrompt
            | LoroActionStep::ForwardPermissionReply { .. }
            | LoroActionStep::CancelPendingPermission { .. }
            | LoroActionStep::SendAgentSteer { .. }
            | LoroActionStep::SteerRejected { .. }
            | LoroActionStep::InterruptAgent
            | LoroActionStep::BeginSettling { .. }
            | LoroActionStep::FinalizeTurn { .. } => {}
        }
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
                let state_snapshot = guard.state.clone();
                let (next_state, _actions) = step(
                    state_snapshot,
                    KernelEvent::SettlingCompleted {
                        generation: settle_gen_or(generation, &guard.state.phase),
                    },
                );
                let phase_after = next_state.phase.name();
                guard.state = next_state;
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

    #[allow(clippy::too_many_arguments)]
    async fn spawn_warm_agent(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        cfg: &AgentConfigRecord,
        cwd: &Path,
        fingerprint: &str,
        external_mcp_mounts: Vec<McpServerMount>,
        mcp_selection_digest: String,
        resume_session_id: Option<&str>,
        generation: Generation,
        slot: &Arc<Mutex<SessionSlot>>,
    ) -> Result<WarmAgentHandle, String> {
        if self.shutdown_token.is_cancelled() {
            return Err("runner is shutting down".to_string());
        }
        let mcp_mounts = build_session_mcp_mounts(
            &self.mcp_endpoint,
            self.mcp_stdio_mount_builder.as_ref(),
            &self.deps.machine_id,
            workspace_id,
            &SessionId(session_id.to_owned()),
            cwd,
            &external_mcp_mounts,
        );
        let resume_owned = resume_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let active_generation = Arc::new(AtomicU64::new(generation.0));
        let sink = PersistentAcpSink::new(ev_tx, Arc::clone(&active_generation));
        let sink_for_spawn = Arc::clone(&sink) as Arc<dyn AcpEventSink>;

        let port = launch_loro_acp_session_port(
            Arc::clone(&self.deps),
            cfg.clone(),
            cwd.to_path_buf(),
            mcp_mounts,
            resume_owned,
            sink_for_spawn,
        )
        .await?;
        let seq = self.warm_agent_seq.fetch_add(1, Ordering::Relaxed);
        let instance_id = format!("loro-warm-{seq}");
        let exited = Arc::new(AtomicBool::new(false));
        let installed = {
            let mut guard = slot.lock();
            let still_preparing = !self.shutdown_token.is_cancelled()
                && matches!(
                    &guard.state.phase,
                    SessionPhase::Preparing { generation: g, .. } if *g == generation
                );
            if still_preparing {
                guard.warm = Some(WarmLoroAgent {
                    instance_id: instance_id.clone(),
                    fingerprint: fingerprint.to_string(),
                    mcp_selection_digest: mcp_selection_digest.clone(),
                    cwd: cwd.to_path_buf(),
                    port: Arc::clone(&port),
                    active_generation: Arc::clone(&active_generation),
                    events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
                    exited,
                });
                guard
                    .native_watch_tx
                    .send_replace((guard.state.native_activity, false));
                true
            } else {
                false
            }
        };
        if !installed {
            active_generation.store(0, Ordering::SeqCst);
            terminate_port_blocking(
                port,
                "loro_runner.stale_spawn_terminate_join",
                "loro_runner.stale_spawn_terminate",
            )
            .await;
            return Err("agent preparation cancelled or superseded".to_string());
        }

        let requester_uid = {
            let guard = slot.lock();
            if guard.state.default_requester_user_id.is_empty() {
                "local-host".to_string()
            } else {
                guard.state.default_requester_user_id.clone()
            }
        };
        Ok(WarmAgentHandle {
            agent_instance_id: instance_id,
            adapter_id: fingerprint.to_string(),
            mcp_selection_digest,
            owner_user_id: requester_uid,
            advertises_session_activity: true,
        })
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
                        let Some(TaggedAcpEvent { generation: ev_gen, event: ev }) = maybe_ev else {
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
        slot.lock().pending_perm_meta.insert(
            request_id.clone(),
            PendingPermMeta {
                tool_call_id: tool_call_id.clone(),
                options: options.clone(),
            },
        );
        let actions = self.step_slot(
            slot,
            session_id,
            KernelEvent::AgentRequestedPermission {
                generation,
                request_id,
                tool_call_id,
                requested_at_ms: now_ms,
                auto_resolve_at_ms,
            },
            "permission_requested",
        );
        let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
        for action in actions {
            match action {
                KernelAction::PublishPermissionPrompt {
                    turn_id: tid,
                    request_id: req_id,
                    tool_call_id: tcid,
                    ..
                } => {
                    sink.publish_permission_prompt(
                        &tid,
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
                    sink.set_meta_status(
                        json!({ "type": "requestPermission" }),
                        Some(json!({ "type": "requestPermission" })),
                        None,
                        None,
                    )
                    .await;
                }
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
