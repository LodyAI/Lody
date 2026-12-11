use crate::acp_helpers::{PromptFailureDisposition, prompt_failure_kernel_events};
use crate::actor::extract_auto_resolve_at_ms;
use crate::finalize_runner::{
    FinalizationHooks, FinalizationRunnerInput, FinalizationStageBudgets,
    run_finalization_pipeline, trace_kernel_step,
};
use crate::session_history_sink::{
    DiffCaptureScopeFallback, DrainAllPermMeta as _, LoroHistorySink, PendingPermMeta,
    PermissionPromptInput, RoostMutatedCallback, STREAM_FLUSH_BYTES, SessionHistorySink,
    ToolCallDetailInput, active_turn_id, apply_turn_config_options, build_loro_mcp_mounts,
    build_loro_prompt_blocks, cancel_pending_permission_sink, execute_native_completion_sink,
    extract_roost_resolved_permissions, finish_loro_simple_failure, flush_text_thought_buffers,
    map_native_activity, publish_running_presence_sink, reconcile_loro_session_startup_processing,
    resolve_loro_session_cwd, resolve_loro_turn_config, settle_gen_or,
};
use crate::{DaemonDependencies, McpStdioMountBuilder};
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{
    FinalizationContext, FrozenTurnInvocation, Generation, KernelAction, KernelEvent,
    NativeSessionActivity, PresencePublishReason, SessionPhase, SessionState, SteerOutcome,
    TurnOutcome, TurnSourceKind, TurnTerminalReason, WarmAgentHandle, step,
};
use lody_ports::{
    AcpEventSink, AcpInboundEvent, AcpSessionPort, AgentConfigRecord, DataPlanePushSink,
    DataPlaneRoom, DataPlaneSyncPort, LoroMetaSessionInfo, LoroPendingUserTurn,
    LoroSessionDocMutation, MachineFlockSessionCommand, PermissionDecision, PortError,
    PortErrorKind, PortResult, SessionAttachmentPort, SessionLiveActivity, SessionLiveStatus,
    SteerVerdict, WorkspaceId, WorkspaceSecurityMode,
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
use tokio::sync::{Notify, mpsc, oneshot, watch};

const STREAM_FLUSH_INTERVAL: Duration = Duration::from_millis(45);

struct PersistentAcpSink {
    tx: mpsc::UnboundedSender<AcpInboundEvent>,
}

impl PersistentAcpSink {
    fn new(tx: mpsc::UnboundedSender<AcpInboundEvent>) -> Arc<Self> {
        Arc::new(Self { tx })
    }
}

impl AcpEventSink for PersistentAcpSink {
    fn on_acp_event(&self, event: AcpInboundEvent) {
        self.tx
            .send(event)
            .log_trace_if_err("loro_runner.acp_event_send");
    }
}

struct WarmLoroAgent {
    instance_id: String,
    fingerprint: String,
    cwd: PathBuf,
    port: Arc<dyn AcpSessionPort>,
    events_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<AcpInboundEvent>>>,
    exited: Arc<AtomicBool>,
}

struct IdlePumpHandle {
    stop_notify: Arc<Notify>,
    join: tokio::task::JoinHandle<()>,
}

struct SessionSlot {
    state: SessionState,
    warm: Option<WarmLoroAgent>,
    idle_pump: Option<IdlePumpHandle>,
    drain_active: bool,
    interrupt_cancel: bool,
    queued_inputs: usize,
    is_roost: bool,
    cancel_signal: Arc<AtomicBool>,
    drain_wake: Arc<Notify>,
    cancel_waiters: Vec<oneshot::Sender<()>>,
    pending_perm_meta: BTreeMap<String, PendingPermMeta>,
    native_watch_tx: watch::Sender<(NativeSessionActivity, bool)>,
    turn_generation_active: Option<Generation>,
}

impl SessionSlot {
    fn new(session_id: &str, workspace_encrypted: bool, permission_timeout_ms: u64) -> Self {
        let mut state = SessionState::new(session_id, workspace_encrypted, 0);
        state.permission_timeout_ms = permission_timeout_ms;
        let (native_watch_tx, _) = watch::channel((NativeSessionActivity::Unsupported, false));
        Self {
            state,
            warm: None,
            idle_pump: None,
            drain_active: false,
            interrupt_cancel: false,
            queued_inputs: 0,
            is_roost: false,
            cancel_signal: Arc::new(AtomicBool::new(false)),
            drain_wake: Arc::new(Notify::new()),
            cancel_waiters: Vec::new(),
            pending_perm_meta: BTreeMap::new(),
            native_watch_tx,
            turn_generation_active: None,
        }
    }

    fn resolve_cancel_waiters(&mut self) {
        for waiter in self.cancel_waiters.drain(..) {
            let _sent = waiter.send(());
        }
    }
}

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
        }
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
        let mut verdict = SteerVerdict::NotApplied;
        for action in actions {
            match action {
                KernelAction::SteerRejected { reason, .. } => {
                    return Err(PortError::new(PortErrorKind::Conflict, reason));
                }
                KernelAction::SendAgentSteer {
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
                _ => {}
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
            let (actions, is_roost, cancel_sig, wake, port, waiter_opt) = {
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
                guard.cancel_signal.store(true, Ordering::SeqCst);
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
                    Arc::clone(&guard.cancel_signal),
                    Arc::clone(&guard.drain_wake),
                    guard.warm.as_ref().map(|w| Arc::clone(&w.port)),
                    waiter,
                )
            };
            drop(cancel_sig);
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
        // Phase ordering invariant: CancelPendingPermission MUST precede InterruptAgent (session/cancel),
        // and PersistEarlyCancelOutcome persists canceled status before EndAcpState.
        for action in actions {
            match action {
                KernelAction::CancelPendingPermission {
                    turn_id,
                    request_id,
                    ..
                } => {
                    let perm_meta = slot.lock().pending_perm_meta.remove(&request_id);
                    let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                    let assistant_id = format!("assistant-{turn_id}");
                    sink.resolve_permission_outcome(
                        &turn_id,
                        &assistant_id,
                        &request_id,
                        perm_meta.as_ref().map(|m| m.tool_call_id.as_str()),
                        perm_meta.as_ref().map_or(&[][..], |m| m.options.as_slice()),
                        None,
                        true,
                        now_ms,
                    )
                    .await;
                    emit_parity_event(&ParityTraceEvent::PermissionResolved {
                        workspace_id: ws.0.clone(),
                        session_id: session_id.to_string(),
                        request_id: request_id.clone(),
                        option_id: "cancelled".to_string(),
                    });
                    if let Some(p) = port {
                        let p_owned = Arc::clone(p);
                        let req_id = request_id.clone();
                        let res = tokio::task::spawn_blocking(move || {
                            p_owned.reply_permission(&PermissionDecision {
                                request_id: req_id,
                                selected_option_id: None,
                                cancelled: true,
                                notes: None,
                            })
                        })
                        .await;
                        if let Ok(inner) = res {
                            inner.log_warn_if_err("loro_runner.cancel_pending_permission");
                        }
                    }
                }
                KernelAction::InterruptAgent { .. } => {
                    if let Some(p) = port {
                        let p_owned = Arc::clone(p);
                        if let Ok(res) =
                            tokio::task::spawn_blocking(move || p_owned.cancel_turn()).await
                        {
                            res.log_debug_if_err("loro_runner.interrupt_agent");
                        }
                    }
                }
                KernelAction::PersistEarlyCancelOutcome { turn_id, .. } => {
                    sink.persist_user_turn_outcome(&turn_id, "canceled", false)
                        .await;
                }
                KernelAction::RetireAgent { .. } => {
                    self.drop_warm_agent(slot).await;
                }
                _ => {}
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
                match action {
                    KernelAction::ForwardPermissionReply {
                        request_id,
                        selected_option_id,
                        cancelled,
                        ..
                    } => {
                        let perm_meta = slot.lock().pending_perm_meta.remove(&request_id);
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        if let Some(tid) = active_tid.as_deref() {
                            let assistant_id = format!("assistant-{tid}");
                            sink.resolve_permission_outcome(
                                tid,
                                &assistant_id,
                                &request_id,
                                perm_meta.as_ref().map(|m| m.tool_call_id.as_str()),
                                perm_meta.as_ref().map_or(&[][..], |m| m.options.as_slice()),
                                selected_option_id.as_deref(),
                                cancelled,
                                now_ms,
                            )
                            .await;
                        }
                        if let Some(p) = port.as_ref() {
                            let p_owned = Arc::clone(p);
                            let dec = PermissionDecision {
                                request_id: request_id.clone(),
                                selected_option_id: selected_option_id.clone(),
                                cancelled,
                                notes: decision.notes.clone(),
                            };
                            let ok =
                                tokio::task::spawn_blocking(move || p_owned.reply_permission(&dec))
                                    .await
                                    .ok()
                                    .is_some_and(|r| r.is_ok());
                            if ok {
                                forwarded = true;
                                emit_parity_event(&ParityTraceEvent::PermissionResolved {
                                    workspace_id: ws.0.clone(),
                                    session_id: session_id.to_string(),
                                    request_id,
                                    option_id: selected_option_id
                                        .unwrap_or_else(|| "cancelled".to_string()),
                                });
                            }
                        }
                    }
                    KernelAction::PublishRunningPresence { reason } => {
                        self.publish_presence_for_reason(&sink, &slot, reason).await;
                    }
                    _ => {}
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
        let Some(slot) = self
            .slots
            .lock()
            .get(&(workspace_id.0.clone(), session_id.to_string()))
            .cloned()
        else {
            return;
        };
        let actions = self.step_slot(
            &slot,
            session_id,
            KernelEvent::ArchiveRequested,
            "archive_requested",
        );
        self.stop_idle_pump(&slot).await;
        for action in actions {
            if let KernelAction::RetireAgent { .. } = action {
                self.drop_warm_agent(&slot).await;
            }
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

        let (
            resolved_ws,
            state,
            reason,
            turn_started_at,
            last_output_at,
            current_action,
            cached_queued,
        ) = if let Some((ws, slot)) = slot_opt {
            let mut guard = slot.lock();
            guard.state.last_observed_clock_ms = now;
            let snap = guard.state.live_snapshot();
            (
                ws,
                snap.state.to_string(),
                None,
                snap.turn_started_at,
                snap.last_output_at,
                snap.current_action,
                Some(guard.queued_inputs),
            )
        } else {
            (
                workspace_id.clone(),
                "unknown".to_string(),
                Some("No active session presence or pending daemon work was observed.".to_string()),
                None,
                None,
                None,
                None,
            )
        };

        let activity = if include_activity {
            let queued_inputs = match cached_queued {
                Some(q) => q,
                None => self
                    .data_plane
                    .read_loro_session_control(&resolved_ws, session_id)
                    .map(|c| c.queued_count)
                    .unwrap_or(0),
            };
            Some(SessionLiveActivity {
                turn_started_at,
                last_output_at,
                current_action,
                queued_inputs,
            })
        } else {
            None
        };

        SessionLiveStatus {
            state,
            observed_at_ms: now,
            reason,
            activity,
        }
    }

    pub(crate) fn shutdown(&self) {
        let slots: Vec<(WorkspaceId, String, Arc<Mutex<SessionSlot>>)> = {
            let map = self.slots.lock();
            map.iter()
                .map(|((ws, sid), s)| (WorkspaceId(ws.clone()), sid.clone(), Arc::clone(s)))
                .collect()
        };
        for (_, sid, slot) in slots {
            let actions = self.step_slot(&slot, &sid, KernelEvent::ShutdownRequested, "shutdown");
            let mut guard = slot.lock();
            if let Some(pump) = guard.idle_pump.take() {
                pump.stop_notify.notify_one();
                pump.join.abort();
            }
            guard.cancel_signal.store(true, Ordering::SeqCst);
            guard.resolve_cancel_waiters();
            guard.drain_wake.notify_one();
            let _retired = actions
                .iter()
                .any(|a| matches!(a, KernelAction::RetireAgent { .. }));
            let warm = guard.warm.take();
            drop(guard);
            if let Some(w) = warm {
                w.port
                    .terminate()
                    .log_debug_if_err("loro_runner.shutdown_terminate");
            }
        }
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
        let mid = self.deps.machine_id.0.clone();
        match room {
            DataPlaneRoom::FlockDoc { flock_doc_id } => {
                let expected = format!("{}:mf:{mid}", workspace_id.0);
                if flock_doc_id != expected {
                    return;
                }
                let dp = Arc::clone(&self.data_plane);
                let ws_clone = workspace_id.clone();
                let mid_clone = mid.clone();
                let cmds = tokio::task::spawn_blocking(move || {
                    dp.drain_machine_flock_session_commands(&ws_clone, &mid_clone)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
                if !cmds.is_empty() {
                    for cmd in cmds {
                        let sid = match cmd {
                            MachineFlockSessionCommand::Archive { session_id }
                            | MachineFlockSessionCommand::Delete { session_id } => session_id,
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
                let dp = Arc::clone(&self.data_plane);
                let ws_clone = workspace_id.clone();
                let mid_clone = mid.clone();
                let sessions = tokio::task::spawn_blocking(move || {
                    dp.list_machine_sessions_needing_dispatch(&ws_clone, &mid_clone)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();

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
                let dp = Arc::clone(&self.data_plane);
                let ws_clone = workspace_id.clone();
                let sid_clone = session_id.clone();
                if let Ok(Ok(ctrl)) = tokio::task::spawn_blocking(move || {
                    dp.read_loro_session_control(&ws_clone, &sid_clone)
                })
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
                if is_roost {
                    let dp = Arc::clone(&self.data_plane);
                    let ws_clone = workspace_id.clone();
                    let sid_clone = session_id.clone();
                    if let Ok(Ok(entries)) = tokio::task::spawn_blocking(move || {
                        dp.roost_read_raw_entries(&ws_clone, &sid_clone)
                    })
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
        let slot = self.slot_for(&workspace_id, &session_id);
        let should_spawn = {
            let mut guard = slot.lock();
            if guard.drain_active || guard.state.is_archived() {
                false
            } else {
                guard.drain_active = true;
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
        let mut skip_auto_promote = false;
        loop {
            let Some(meta) = self
                .lookup_owned_session_meta(&workspace_id, &session_id)
                .await
            else {
                break;
            };
            if meta.is_archived {
                break;
            }

            let is_roost = meta.history_backend.as_deref() == Some("roost");
            slot.lock().is_roost = is_roost;
            self.reconcile_session_startup_processing(&workspace_id, &session_id, is_roost)
                .await;

            let dp = Arc::clone(&self.data_plane);
            let ws_clone = workspace_id.clone();
            let sid_clone = session_id.clone();
            let pending = tokio::task::spawn_blocking(move || {
                dp.read_pending_loro_session_turns(&ws_clone, &sid_clone)
            })
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();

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
                self.execute_turn(&workspace_id, &session_id, &meta, turn, &slot)
                    .await;
                let (was_cancelled, was_interrupt) = {
                    let mut guard = slot.lock();
                    let cancelled =
                        guard.state.live_snapshot().state == "idle" && guard.interrupt_cancel;
                    let cancel_sig = guard.cancel_signal.swap(false, Ordering::SeqCst);
                    let interrupt = std::mem::take(&mut guard.interrupt_cancel);
                    (cancel_sig || cancelled, interrupt)
                };
                skip_auto_promote = was_cancelled && !was_interrupt;
                if !skip_auto_promote
                    && self
                        .promote_first_queued(&workspace_id, &session_id, is_roost, &slot)
                        .await
                {
                    continue;
                }
                continue;
            }

            if !skip_auto_promote
                && self
                    .promote_first_queued(&workspace_id, &session_id, is_roost, &slot)
                    .await
            {
                continue;
            }

            // Re-check once before clearing `drain_active` in case new work landed while promoting.
            let more_pending = self
                .data_plane
                .read_pending_loro_session_turns(&workspace_id, &session_id)
                .ok()
                .is_some_and(|v| !v.is_empty())
                || self.has_rpc_pending_turn(&workspace_id.0, &session_id);
            if more_pending {
                skip_auto_promote = false;
                continue;
            }

            slot.lock().drain_active = false;
            return;
        }

        slot.lock().drain_active = false;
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
        let dp_q = Arc::clone(&self.data_plane);
        let ws_q = workspace_id.clone();
        let sid_q = session_id.to_string();
        let ts = self.deps.clock.now_iso_utc();
        let promoted = match tokio::task::spawn_blocking(move || {
            dp_q.mutate_loro_session_doc(
                &ws_q,
                &sid_q,
                is_roost,
                &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                    new_turn_id,
                    timestamp: ts,
                },
            )
        })
        .await
        {
            Ok(Ok(opt)) => opt,
            Ok(Err(err)) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = session_id,
                    error = %err,
                    "failed promoting queued inbox message"
                );
                None
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    session_id = session_id,
                    error = %err,
                    "promote queued inbox task join failed"
                );
                None
            }
        };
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
        let dp = Arc::clone(&self.data_plane);
        let ws = workspace_id.clone();
        let mid = self.deps.machine_id.0.clone();
        let target = session_id.to_string();
        tokio::task::spawn_blocking(move || dp.read_session_meta_entry(&ws, &target))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten()
            .filter(|info| info.machine_id == mid)
    }

    async fn execute_turn(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        meta: &LoroMetaSessionInfo,
        turn: LoroPendingUserTurn,
        slot: &Arc<Mutex<SessionSlot>>,
    ) {
        self.stop_idle_pump(slot).await;

        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let turn_id = turn.turn_id.clone();
        let assistant_id = format!("assistant-{turn_id}");
        let cfg = resolve_loro_turn_config(
            &self.data_plane,
            &self.deps.machine_id.0,
            workspace_id,
            meta,
            &turn,
        )
        .await;
        let cwd = resolve_loro_session_cwd(
            &self.data_plane,
            &self.deps.machine_id.0,
            &self.deps.default_cwd,
            workspace_id,
            meta,
        )
        .await;
        let fingerprint = format!(
            "{}:{}:{}:{}",
            cfg.id,
            cfg.cli_type,
            cfg.agent_type,
            cwd.display()
        );
        let workspace_encrypted = self.is_workspace_encrypted(workspace_id);

        {
            let mut guard = slot.lock();
            guard.cancel_signal.store(false, Ordering::SeqCst);
            guard.interrupt_cancel = false;
            guard.is_roost = is_roost;
            guard.pending_perm_meta.clear();
            guard.state.workspace_encrypted = workspace_encrypted;
            guard.state.has_worktree_or_project =
                meta.local_project_id.is_some() || meta.local_project_path.is_some();
            if let Some(warm) = &guard.warm
                && (warm.exited.load(Ordering::SeqCst) || warm.cwd != cwd)
            {
                // Retire dead warm handle inside kernel phase if still cached.
                let old = guard.warm.take();
                if let Some(w) = old {
                    std::thread::spawn(move || {
                        w.port
                            .terminate()
                            .log_debug_if_err("loro_runner.dead_warm_terminate");
                    });
                }
                if let SessionPhase::Idle { retained_turn, .. } = &guard.state.phase {
                    guard.state.phase = SessionPhase::Idle {
                        retained_turn: retained_turn.clone(),
                        warm_agent: None,
                    };
                }
            } else if let Some(warm) = &guard.warm
                && let SessionPhase::Idle {
                    retained_turn,
                    warm_agent: None,
                } = &guard.state.phase
            {
                let owner_uid = guard.state.default_requester_user_id.clone();
                guard.state.phase = SessionPhase::Idle {
                    retained_turn: retained_turn.clone(),
                    warm_agent: Some(WarmAgentHandle {
                        agent_instance_id: warm.instance_id.clone(),
                        adapter_id: warm.fingerprint.clone(),
                        mcp_selection_digest: "default".to_string(),
                        owner_user_id: if owner_uid.is_empty() {
                            turn.user_id
                                .clone()
                                .unwrap_or_else(|| "local-host".to_string())
                        } else {
                            owner_uid
                        },
                        advertises_session_activity: true,
                    }),
                };
            }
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
            mcp_selection_digest: "default".to_string(),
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

        let sink = self.history_sink_for(workspace_id, session_id, is_roost);
        let started_ms = self.deps.clock.now_epoch_ms().as_u64();
        let started_iso = self.deps.clock.now_iso_utc();
        let model_info = turn.model_id.as_ref().map(|m| {
            json!({
                "modelId": m,
                "name": m,
            })
        });
        sink.mark_turn_processing(
            &turn_id,
            &assistant_id,
            started_ms,
            &started_iso,
            model_info,
        )
        .await;

        drop(self.step_slot(
            slot,
            session_id,
            KernelEvent::UserTurnBecameDurable {
                turn_id: turn_id.clone(),
            },
            "user_turn_durable",
        ));

        let mut actions = VecDeque::from(self.step_slot(
            slot,
            session_id,
            KernelEvent::SubmitInput { invocation },
            "submit_input",
        ));

        'turn_exec: loop {
            let mut active_gen: Option<Generation> = None;
            let mut active_events_rx: Option<
                Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<AcpInboundEvent>>>,
            > = None;
            let mut prepared_ready = false;

            while let Some(action) = actions.pop_front() {
                match action {
                    KernelAction::PrepareNewAgent { generation, .. } => {
                        active_gen = Some(generation);
                        self.drop_warm_agent(slot).await;
                        match self
                            .spawn_warm_agent(
                                workspace_id,
                                session_id,
                                &cfg,
                                &cwd,
                                &fingerprint,
                                meta.acp_session_id.as_deref(),
                                slot,
                            )
                            .await
                        {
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
                    KernelAction::ReuseWarmAgent { generation, .. } => {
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
                            guard.warm.as_ref().map(|w| {
                                (
                                    WarmAgentHandle {
                                        agent_instance_id: w.instance_id.clone(),
                                        adapter_id: w.fingerprint.clone(),
                                        mcp_selection_digest: "default".to_string(),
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
                            actions.extend(self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::AgentDisconnectedBeforeEvents { generation },
                                "missing_warm_agent",
                            ));
                        }
                    }
                    KernelAction::RetireAgent { .. } => {
                        self.drop_warm_agent(slot).await;
                    }
                    KernelAction::PublishRunningPresence { reason } => {
                        self.publish_presence_for_reason(&sink, slot, reason).await;
                    }
                    KernelAction::StartAgentPrompt { generation, .. } => {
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
                        apply_turn_config_options(&port, &turn).await;
                        let prompt_blocks = build_loro_prompt_blocks(
                            &self.attachments,
                            workspace_id,
                            session_id,
                            &turn,
                        )
                        .await;
                        let port_send = Arc::clone(&port);
                        let send_res = tokio::task::spawn_blocking(move || {
                            port_send.send_prompt_blocks(&prompt_blocks)
                        })
                        .await
                        .unwrap_or_else(|e| {
                            Err(lody_ports::PortError::new(
                                lody_ports::PortErrorKind::Internal,
                                e.to_string(),
                            ))
                        });
                        if let Err(err) = send_res {
                            let (can_retry, already_cancelling) = {
                                let guard = slot.lock();
                                let retry = matches!(
                                    &guard.state.phase,
                                    SessionPhase::Running(r) if r.can_retry_stale_acp_before_events(workspace_encrypted)
                                );
                                (retry, guard.state.is_cancelling())
                            };
                            let (disp, events) = prompt_failure_kernel_events(
                                err.acp_failure(),
                                &format!("ACP prompt dispatch failed: {}", err.message),
                                can_retry,
                                already_cancelling,
                                generation,
                                &workspace_id.0,
                                session_id,
                                "loro_runner.send_prompt_failed",
                            );
                            let stage = match disp {
                                PromptFailureDisposition::Cancelled => "prompt_send_cancelled",
                                PromptFailureDisposition::RetryPreEvent => {
                                    "stale_acp_pre_event_retry"
                                }
                                PromptFailureDisposition::Failed { .. } => {
                                    self.drop_warm_agent(slot).await;
                                    "prompt_send_failed"
                                }
                            };
                            for ke in events {
                                actions.extend(self.step_slot(slot, session_id, ke, stage));
                            }
                        } else {
                            slot.lock().turn_generation_active = Some(generation);
                            prepared_ready = true;
                        }
                    }
                    KernelAction::BeginSettling {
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
                            &assistant_id,
                            generation,
                            reason,
                            outcome,
                            finalization_ctx,
                            err_text,
                            Some(cwd.clone()),
                            slot,
                            &sink,
                            true,
                        )
                        .await;
                        return;
                    }
                    KernelAction::PersistEarlyCancelOutcome { turn_id: tid, .. } => {
                        sink.persist_user_turn_outcome(&tid, "canceled", false)
                            .await;
                    }
                    KernelAction::FinalizeTurn {
                        turn_id: tid,
                        reason,
                        outcome,
                    } => {
                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        if outcome == TurnOutcome::Canceled {
                            sink.persist_user_turn_outcome(&tid, "canceled", true).await;
                            sink.end_assistant_turn(&tid, &assistant_id, now_ms, None)
                                .await;
                            sink.set_idle_meta_and_presence(now_ms, true).await;
                            slot.lock().resolve_cancel_waiters();
                        } else {
                            let msg = match &reason {
                                TurnTerminalReason::AgentFailed { code } => code.as_str(),
                                _ => "Turn failed before start",
                            };
                            self.finish_simple_failure(&tid, &assistant_id, msg, slot, &sink)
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
                    _ => {}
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
            let mut cancel_drain_deadline_ms: Option<u64> = None;

            enum LoopExit {
                Settling {
                    turn_id: String,
                    generation: Generation,
                    reason: TurnTerminalReason,
                    outcome: TurnOutcome,
                    finalization_ctx: FinalizationContext,
                    acp_already_ended: bool,
                },
                RetryPrepare(Vec<KernelAction>),
                FailedNoRetry,
            }

            let mut ev_rx = events_rx_arc.lock().await;
            let loop_exit = loop {
                if let SessionPhase::Settling {
                    invocation,
                    generation: s_gen,
                    reason,
                    outcome,
                    finalization_ctx,
                    ..
                } = &slot.lock().state.phase
                {
                    break LoopExit::Settling {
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
                    _ = flush_ticker.tick() => {
                        self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                    }
                    _ = cancel_wake.notified() => {
                        // Re-evaluates phase / cancel_drain_deadline_ms at top of loop.
                    }
                    _ = &mut sleep_fut => {
                        let now_mono = self.deps.clock.now_monotonic_ms().as_u64();
                        if let Some(dl) = cancel_drain_deadline_ms
                            && now_mono >= dl
                        {
                            self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            let actions = self.step_slot(
                                slot,
                                session_id,
                                KernelEvent::CancelDrainTimedOut { generation },
                                "cancel_drain_timeout",
                            );
                            if let Some(KernelAction::BeginSettling { turn_id: tid, generation: g, reason, outcome, finalization_ctx }) =
                                actions.into_iter().find(|a| matches!(a, KernelAction::BeginSettling { .. }))
                            {
                                break LoopExit::Settling {
                                    turn_id: tid,
                                    generation: g,
                                    reason,
                                    outcome,
                                    finalization_ctx,
                                    acp_already_ended: true,
                                };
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
                            self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                            let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
                            for action in actions {
                                self.execute_running_action(
                                    workspace_id,
                                    session_id,
                                    &assistant_id,
                                    slot,
                                    &sink,
                                    port_opt.as_ref(),
                                    action,
                                    &mut text_buf,
                                    &mut thought_buf,
                                ).await;
                            }
                        }
                    }
                    maybe_ev = ev_rx.recv() => {
                        let Some(ev) = maybe_ev else {
                            self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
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
                            if let Some(KernelAction::BeginSettling { turn_id: tid, generation: g, reason, outcome, finalization_ctx }) =
                                actions.into_iter().find(|a| matches!(a, KernelAction::BeginSettling { .. }))
                            {
                                break LoopExit::Settling {
                                    turn_id: tid,
                                    generation: g,
                                    reason,
                                    outcome,
                                    finalization_ctx,
                                    acp_already_ended: true,
                                };
                            }
                            break LoopExit::FailedNoRetry;
                        };

                        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                        let mut exit_decision: Option<LoopExit> = None;
                        let mut pending_events = VecDeque::new();
                        match ev {
                            AcpInboundEvent::MessageChunk { text } => {
                                if !thought_buf.is_empty() {
                                    self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                                }
                                pending_events.push_back(KernelEvent::AgentOutputChunk {
                                    generation,
                                    text,
                                    observed_at_ms: now_ms,
                                });
                            }
                            AcpInboundEvent::ThoughtChunk { text } => {
                                if !text_buf.is_empty() {
                                    self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                                }
                                pending_events.push_back(KernelEvent::AgentThoughtChunk {
                                    generation,
                                    text,
                                    observed_at_ms: now_ms,
                                });
                            }
                            AcpInboundEvent::ToolStatus { tool_call_id, title, status } => {
                                self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                                pending_events.push_back(KernelEvent::AgentToolStatus {
                                    generation,
                                    tool_call_id,
                                    title,
                                    status,
                                });
                            }
                            AcpInboundEvent::ToolCallDetail { tool_call_id, title, status, kind, raw_input, raw_output, content, meta, locations, tool_name } => {
                                self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                                pending_events.push_back(KernelEvent::AgentToolCallDetail {
                                    generation,
                                    tool_call_id,
                                    title,
                                    status,
                                    kind,
                                    raw_input,
                                    raw_output,
                                    content,
                                    meta,
                                    locations,
                                    tool_name,
                                    observed_at_ms: now_ms,
                                });
                            }
                            AcpInboundEvent::PlanUpdated { entries } => {
                                self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                                pending_events.push_back(KernelEvent::AgentPlanUpdated {
                                    generation,
                                    entries,
                                    observed_at_ms: now_ms,
                                });
                            }
                            AcpInboundEvent::PermissionRequest { request_id, tool_call_id, title } => {
                                self.handle_inbound_permission(
                                    workspace_id,
                                    session_id,
                                    generation,
                                    &turn_id,
                                    &assistant_id,
                                    request_id,
                                    tool_call_id,
                                    title,
                                    Vec::new(),
                                    slot,
                                    &sink,
                                    &mut text_buf,
                                    &mut thought_buf,
                                )
                                .await;
                                continue;
                            }
                            AcpInboundEvent::PermissionOptions { request_id, tool_call_id, title, options } => {
                                self.handle_inbound_permission(
                                    workspace_id,
                                    session_id,
                                    generation,
                                    &turn_id,
                                    &assistant_id,
                                    request_id,
                                    tool_call_id,
                                    title,
                                    options,
                                    slot,
                                    &sink,
                                    &mut text_buf,
                                    &mut thought_buf,
                                )
                                .await;
                                continue;
                            }
                            AcpInboundEvent::SessionActivity { activity } => {
                                let native = map_native_activity(activity);
                                pending_events.push_back(KernelEvent::AgentNativeActivityUpdated {
                                    generation,
                                    activity: native,
                                });
                            }
                            AcpInboundEvent::AvailableCommandsUpdated { commands } => {
                                pending_events.push_back(KernelEvent::AgentAvailableCommandsUpdated {
                                    generation,
                                    commands: Value::Array(commands),
                                });
                            }
                            AcpInboundEvent::ConfigOptionsUpdated { config_options } => {
                                pending_events.push_back(KernelEvent::AgentConfigOptionsUpdated {
                                    generation,
                                    config_options: Value::Array(config_options),
                                });
                            }
                            AcpInboundEvent::PromptFinished { stop_reason } => {
                                self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                                let already_cancelling = slot.lock().state.is_cancelling();
                                if stop_reason == "cancelled" && !already_cancelling {
                                    pending_events.push_back(KernelEvent::CancelRequested {
                                        pause_inbox: false,
                                        marker: None,
                                    });
                                }
                                pending_events.push_back(KernelEvent::AgentPromptFinished { generation });
                            }
                            AcpInboundEvent::PromptFailed { message, failure } => {
                                self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                                let (can_retry, already_cancelling) = {
                                    let guard = slot.lock();
                                    let retry = matches!(
                                        &guard.state.phase,
                                        SessionPhase::Running(r) if r.can_retry_stale_acp_before_events(workspace_encrypted)
                                    );
                                    (retry, guard.state.is_cancelling())
                                };
                                let (_, events) = prompt_failure_kernel_events(
                                    failure.as_ref(),
                                    &message,
                                    can_retry,
                                    already_cancelling,
                                    generation,
                                    &workspace_id.0,
                                    session_id,
                                    "loro_runner.acp_prompt_failed",
                                );
                                pending_events.extend(events);
                            }
                            AcpInboundEvent::ProcessExited { exit_code, prompt_was_in_flight } => {
                                self.flush_text_thought(&sink, &turn_id, &assistant_id, &mut thought_buf, &mut text_buf).await;
                                if let Some(w) = slot.lock().warm.as_ref() {
                                    w.exited.store(true, Ordering::SeqCst);
                                }
                                let (can_retry, is_cancelling) = {
                                    let guard = slot.lock();
                                    let retry = matches!(
                                        &guard.state.phase,
                                        SessionPhase::Running(r) if r.can_retry_stale_acp_before_events(workspace_encrypted)
                                    );
                                    (retry, guard.state.is_cancelling())
                                };
                                if prompt_was_in_flight && can_retry {
                                    pending_events.push_back(KernelEvent::AgentDisconnectedBeforeEvents { generation });
                                } else if is_cancelling || !prompt_was_in_flight {
                                    pending_events.push_back(KernelEvent::AgentPromptFinished { generation });
                                } else {
                                    pending_events.push_back(KernelEvent::AgentCrashed {
                                        generation,
                                        code: format!("ACP process exited unexpectedly (code: {exit_code:?})"),
                                    });
                                }
                            }
                        }

                        let port_opt = slot.lock().warm.as_ref().map(|w| Arc::clone(&w.port));
                        while let Some(ke) = pending_events.pop_front() {
                            let stage = match &ke {
                                KernelEvent::AgentPromptFinished { .. } => "prompt_finished",
                                KernelEvent::AgentCrashed { .. } => "agent_crashed",
                                KernelEvent::AgentDisconnectedBeforeEvents { .. } => "disconnected_pre_event",
                                KernelEvent::AgentNativeActivityUpdated { .. } => "native_activity",
                                _ => "acp_event",
                            };
                            let actions = self.step_slot(slot, session_id, ke, stage);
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
                                        exit_decision = Some(LoopExit::Settling {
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
                                            &assistant_id,
                                            slot,
                                            &sink,
                                            port_opt.as_ref(),
                                            other,
                                            &mut text_buf,
                                            &mut thought_buf,
                                        ).await;
                                    }
                                }
                            }
                            if !retry_actions.is_empty() && exit_decision.is_none() {
                                exit_decision = Some(LoopExit::RetryPrepare(retry_actions));
                            }
                        }

                        if let Some(exit) = exit_decision {
                            break exit;
                        }
                    }
                }
            };

            drop(ev_rx);
            self.flush_text_thought(
                &sink,
                &turn_id,
                &assistant_id,
                &mut thought_buf,
                &mut text_buf,
            )
            .await;

            match loop_exit {
                LoopExit::RetryPrepare(retry_actions) => {
                    self.drop_warm_agent(slot).await;
                    actions.extend(retry_actions);
                    continue 'turn_exec;
                }
                LoopExit::FailedNoRetry => {
                    self.drop_warm_agent(slot).await;
                    self.finish_simple_failure(
                        &turn_id,
                        &assistant_id,
                        "ACP disconnected before responding",
                        slot,
                        &sink,
                    )
                    .await;
                    break 'turn_exec;
                }
                LoopExit::Settling {
                    turn_id: settle_tid,
                    generation: settle_gen,
                    reason,
                    outcome,
                    finalization_ctx,
                    acp_already_ended,
                } => {
                    if settle_tid != turn_id && matches!(reason, TurnTerminalReason::Completed) {
                        sink.persist_user_turn_outcome(&turn_id, "handled", false)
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
                        &assistant_id,
                        settle_gen,
                        reason,
                        outcome,
                        finalization_ctx,
                        err_text,
                        Some(cwd),
                        slot,
                        &sink,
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
        let now_ms = self.deps.clock.now_epoch_ms().as_u64();
        match action {
            KernelAction::AppendAssistantOutput { turn_id, text } => {
                text_buf.push_str(&text);
                if text_buf.len() >= STREAM_FLUSH_BYTES {
                    let chunk = std::mem::take(text_buf);
                    sink.append_assistant_text(&turn_id, assistant_id, &chunk)
                        .await;
                }
            }
            KernelAction::AppendAssistantThought { turn_id, text } => {
                thought_buf.push_str(&text);
                if thought_buf.len() >= STREAM_FLUSH_BYTES {
                    let chunk = std::mem::take(thought_buf);
                    sink.append_assistant_thought(&turn_id, assistant_id, &chunk)
                        .await;
                }
            }
            KernelAction::RecordToolStatus {
                turn_id,
                tool_call_id,
                title,
                status,
            } => {
                sink.upsert_tool_status(
                    &turn_id,
                    assistant_id,
                    &tool_call_id,
                    &title,
                    &status,
                    now_ms,
                )
                .await;
            }
            KernelAction::RecordToolCallDetail {
                turn_id,
                tool_call_id,
                title,
                status,
                kind,
                raw_input,
                raw_output,
                content,
                meta,
                locations,
                tool_name,
            } => {
                sink.upsert_tool_detail(
                    &turn_id,
                    assistant_id,
                    ToolCallDetailInput {
                        tool_call_id,
                        title,
                        status,
                        kind,
                        raw_input,
                        raw_output,
                        content,
                        meta,
                        locations,
                        tool_name,
                        now_ms,
                    },
                )
                .await;
            }
            KernelAction::RecordPlanUpdate { turn_id, entries } => {
                sink.upsert_plan(&turn_id, assistant_id, entries).await;
            }
            KernelAction::CancelPendingPermission {
                turn_id,
                request_id,
                ..
            } => {
                let perm_meta = slot.lock().pending_perm_meta.remove(&request_id);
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
            KernelAction::PublishRunningPresence { reason } => {
                self.publish_presence_for_reason(sink, slot, reason).await;
            }
            KernelAction::ClearRunningPresence => {
                sink.set_idle_meta_and_presence(now_ms, false).await;
            }
            KernelAction::CompleteNativeBackgroundWork {
                turn_id,
                interrupted,
            } => {
                self.execute_native_completion(sink, &turn_id, interrupted)
                    .await;
            }
            KernelAction::PersistSessionRuntimeConfig {
                available_commands,
                config_options,
            } => {
                sink.persist_runtime_config(available_commands, config_options)
                    .await;
            }
            KernelAction::RetireAgent { .. } => {
                self.drop_warm_agent(slot).await;
            }
            _ => {}
        }
    }

    async fn execute_background_or_config_action(
        &self,
        slot: &Arc<Mutex<SessionSlot>>,
        sink: &LoroHistorySink,
        action: &KernelAction,
    ) {
        match action {
            KernelAction::PersistSessionRuntimeConfig {
                available_commands,
                config_options,
            } => {
                sink.persist_runtime_config(available_commands.clone(), config_options.clone())
                    .await;
            }
            KernelAction::CompleteNativeBackgroundWork {
                turn_id,
                interrupted,
            } => {
                self.execute_native_completion(sink, turn_id, *interrupted)
                    .await;
            }
            KernelAction::AppendAssistantOutput { turn_id, text } => {
                sink.append_assistant_text(turn_id, &format!("assistant-{turn_id}"), text)
                    .await;
            }
            KernelAction::AppendAssistantThought { turn_id, text } => {
                sink.append_assistant_thought(turn_id, &format!("assistant-{turn_id}"), text)
                    .await;
            }
            KernelAction::RetireAgent { .. } => {
                self.drop_warm_agent(slot).await;
            }
            KernelAction::PublishRunningPresence { reason } => {
                self.publish_presence_for_reason(sink, slot, *reason).await;
            }
            KernelAction::ClearRunningPresence => {
                let now_ms = self.deps.clock.now_epoch_ms().as_u64();
                sink.set_idle_meta_and_presence(now_ms, false).await;
            }
            _ => {}
        }
    }

    async fn execute_native_completion(
        &self,
        sink: &LoroHistorySink,
        turn_id: &str,
        interrupted: bool,
    ) {
        execute_native_completion_sink(sink, &self.deps.clock, turn_id, interrupted).await;
    }

    async fn publish_presence_for_reason(
        &self,
        sink: &LoroHistorySink,
        slot: &Arc<Mutex<SessionSlot>>,
        reason: PresencePublishReason,
    ) {
        let acp_sid = slot
            .lock()
            .warm
            .as_ref()
            .map(|w| w.port.acp_session_id().to_string());
        publish_running_presence_sink(sink, &self.deps.clock, acp_sid.as_deref(), reason).await;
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
        let budgets = FinalizationStageBudgets {
            diff_capture: self.settling_timeout,
            drain_acp: self.cancel_drain_timeout,
            ..Default::default()
        };

        let cancel_signal = { slot.lock().cancel_signal.clone() };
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
                        let now_ms = clock.now_epoch_ms().as_u64();
                        for (req_id, meta) in pending_perms {
                            sink_ref
                                .resolve_permission_outcome(
                                    &tid,
                                    &aid,
                                    &req_id,
                                    meta.as_ref().map(|m| m.tool_call_id.as_str()),
                                    meta.as_ref().map_or(&[][..], |m| m.options.as_slice()),
                                    None,
                                    true,
                                    now_ms,
                                )
                                .await;
                            if let Some(p) = port_for_cancel.as_ref() {
                                let p_owned = Arc::clone(p);
                                drop(
                                    tokio::task::spawn_blocking(move || {
                                        p_owned.reply_permission(&PermissionDecision {
                                            request_id: req_id,
                                            selected_option_id: None,
                                            cancelled: true,
                                            notes: None,
                                        })
                                    })
                                    .await,
                                );
                            }
                        }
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
                            let wait_res = tokio::time::timeout(cancel_drain_timeout, async {
                                let mut rx = rx_arc.lock().await;
                                while let Some(ev) = rx.recv().await {
                                    if matches!(
                                        ev,
                                        AcpInboundEvent::PromptFinished { .. }
                                            | AcpInboundEvent::PromptFailed { .. }
                                            | AcpInboundEvent::ProcessExited { .. }
                                    ) {
                                        break;
                                    }
                                }
                            })
                            .await;
                            drop(wait_res);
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
                    cancel_signal: Some(&cancel_signal),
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
        resume_session_id: Option<&str>,
        slot: &Arc<Mutex<SessionSlot>>,
    ) -> Result<WarmAgentHandle, String> {
        let mcp_mounts = build_loro_mcp_mounts(
            &self.mcp_endpoint,
            self.mcp_stdio_mount_builder.as_ref(),
            &self.deps.machine_id,
            workspace_id,
            session_id,
            cwd,
        );
        let deps = Arc::clone(&self.deps);
        let cfg_owned = cfg.clone();
        let cwd_owned = cwd.to_path_buf();
        let resume_owned = resume_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let sink = PersistentAcpSink::new(ev_tx);
        let sink_for_spawn = Arc::clone(&sink) as Arc<dyn AcpEventSink>;

        let launched = tokio::task::spawn_blocking(move || {
            let mut spec = deps
                .artifacts
                .resolve_acp_launch_spec(&cfg_owned, &cwd_owned, mcp_mounts)?;
            let mut merged_env = (deps.agent_env_builder)(&spec.command);
            for (k, v) in spec.env {
                merged_env.insert(k, v);
            }
            spec.env = merged_env;
            spec.resume_session_id = resume_owned;
            deps.acp.launch_session(&spec, sink_for_spawn)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.message)?;

        let port: Arc<dyn AcpSessionPort> = Arc::from(launched);
        let seq = self.warm_agent_seq.fetch_add(1, Ordering::Relaxed);
        let instance_id = format!("loro-warm-{seq}");
        let exited = Arc::new(AtomicBool::new(false));
        {
            let mut guard = slot.lock();
            guard.warm = Some(WarmLoroAgent {
                instance_id: instance_id.clone(),
                fingerprint: fingerprint.to_string(),
                cwd: cwd.to_path_buf(),
                port,
                events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
                exited,
            });
            guard
                .native_watch_tx
                .send_replace((guard.state.native_activity, false));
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
            mcp_selection_digest: "default".to_string(),
            owner_user_id: requester_uid,
            advertises_session_activity: true,
        })
    }

    async fn drop_warm_agent(&self, slot: &Arc<Mutex<SessionSlot>>) {
        self.stop_idle_pump(slot).await;
        let warm = slot.lock().warm.take();
        if let Some(w) = warm
            && let Some(res) = tokio::task::spawn_blocking(move || w.port.terminate())
                .await
                .warn_on_err("loro_runner.drop_warm_terminate_join")
        {
            res.log_debug_if_err("loro_runner.drop_warm_terminate");
        }
    }

    fn spawn_idle_pump_if_warm(
        &self,
        workspace_id: WorkspaceId,
        session_id: String,
        slot: Arc<Mutex<SessionSlot>>,
    ) {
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
                        let Some(ev) = maybe_ev else {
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
                        let now_ms = runner.deps.clock.now_epoch_ms().as_u64();
                        let kernel_ev = match ev {
                            AcpInboundEvent::SessionActivity { activity } => {
                                KernelEvent::AgentNativeActivityUpdated {
                                    generation,
                                    activity: map_native_activity(activity),
                                }
                            }
                            AcpInboundEvent::AvailableCommandsUpdated { commands } => {
                                KernelEvent::AgentAvailableCommandsUpdated {
                                    generation,
                                    commands: Value::Array(commands),
                                }
                            }
                            AcpInboundEvent::ConfigOptionsUpdated { config_options } => {
                                KernelEvent::AgentConfigOptionsUpdated {
                                    generation,
                                    config_options: Value::Array(config_options),
                                }
                            }
                            AcpInboundEvent::ProcessExited { exit_code, .. } => {
                                if let Some(w) = slot_for_task.lock().warm.as_ref() {
                                    w.exited.store(true, Ordering::SeqCst);
                                }
                                KernelEvent::NativeWorkProcessExited {
                                    generation,
                                    exit_code,
                                }
                            }
                            AcpInboundEvent::MessageChunk { text } => KernelEvent::AgentOutputChunk {
                                generation,
                                text,
                                observed_at_ms: now_ms,
                            },
                            AcpInboundEvent::ThoughtChunk { text } => KernelEvent::AgentThoughtChunk {
                                generation,
                                text,
                                observed_at_ms: now_ms,
                            },
                            _ => continue,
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

    async fn stop_idle_pump(&self, slot: &Arc<Mutex<SessionSlot>>) {
        let pump = slot.lock().idle_pump.take();
        if let Some(p) = pump {
            p.stop_notify.notify_one();
            drop(p.join.await);
        }
    }
}
