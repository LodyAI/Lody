use crate::DaemonDependencies;
use crate::McpStdioMountBuilder;
use crate::acp_helpers::{PromptFailureDisposition, prompt_failure_kernel_events};
use crate::loro_prompt_blocks::{
    build_loro_prompt_blocks_with_decorations, prepend_agent_switch_replay_block,
};
use crate::loro_session_runner::steer_config::ActiveTurnConfig;
use crate::session_history_sink::{
    AsyncElicitationMeta, LoroHistorySink, PendingPermMeta, SessionHistorySink,
    ToolCallDetailInput, cancel_async_elicitations, execute_native_completion_sink,
    map_native_activity, spawn_cancel_async_elicitations,
};
use lody_app::McpHttpEndpointConfig;
use lody_kernel::{
    FinalizationContext, Generation, KernelAction, KernelEvent, NativeSessionActivity,
    PresencePublishReason, SessionPhase, SessionState, TurnOutcome, TurnTerminalReason,
    WarmAgentHandle,
};
use lody_ports::{
    AcpEventSink, AcpInboundEvent, AcpSessionPort, AgentConfigRecord, ClockPort, DataPlaneRoom,
    DataPlaneSyncPort, LoroMetaSessionInfo, LoroPendingUserTurn, LoroSessionControlSnapshot,
    LoroSessionDocMutation, McpServerMount, PermissionDecision, PortError, PortErrorKind,
    PortResult, SessionAttachmentPort, SessionLiveActivity, SessionLiveStatus, WorkspaceId,
    WorktreeLease,
};
use lody_telemetry::{ParityTraceEvent, ResultObserveExt as _, emit_parity_event};
use parking_lot::{Mutex, RwLock};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{Notify, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

/// Keep each channel slot small during bursts. Text and thoughts move their
/// strings directly, without reserving space for a whole tool call per chunk.
#[derive(Debug)]
pub(crate) enum TaggedAcpEvent {
    Message(Generation, String),
    Thought(Generation, String),
    Other(Generation, Box<AcpInboundEvent>),
}

impl TaggedAcpEvent {
    fn new(generation: Generation, event: AcpInboundEvent) -> Self {
        match event {
            AcpInboundEvent::MessageChunk { text }
            | AcpInboundEvent::PhasedMessageChunk { text, .. } => Self::Message(generation, text),
            AcpInboundEvent::ThoughtChunk { text } => Self::Thought(generation, text),
            other => Self::Other(generation, Box::new(other)),
        }
    }

    pub(crate) fn into_parts(self) -> (Generation, AcpInboundEvent) {
        match self {
            Self::Message(generation, text) => (generation, AcpInboundEvent::MessageChunk { text }),
            Self::Thought(generation, text) => (generation, AcpInboundEvent::ThoughtChunk { text }),
            Self::Other(generation, event) => (generation, *event),
        }
    }
}

pub(crate) struct WarmLoroAgent {
    pub instance_id: String,
    pub fingerprint: String,
    pub mcp_selection_digest: String,
    pub cwd: PathBuf,
    pub port: Arc<dyn AcpSessionPort>,
    pub active_generation: Arc<AtomicU64>,
    pub events_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<TaggedAcpEvent>>>,
    pub exited: Arc<AtomicBool>,
    pub is_builtin_grok: bool,
    pub reuse_policy: lody_kernel::WarmAgentReusePolicy,
    pub github_credential_lease: Option<Arc<crate::git_credential_broker::GitCredentialLease>>,
    pub credential_owner_user_id: Option<String>,
    pub _mcp_relay_leases: Vec<Arc<dyn std::any::Any + Send + Sync>>,
}

impl WarmLoroAgent {
    pub(crate) fn is_reusable(&self) -> bool {
        !self.exited.load(Ordering::SeqCst)
            && self.reuse_policy == lody_kernel::WarmAgentReusePolicy::Reusable
    }
}

impl Drop for WarmLoroAgent {
    fn drop(&mut self) {
        if let Some(lease) = &self.github_credential_lease {
            lease.revoke();
        }
    }
}

pub(crate) struct IdlePumpHandle {
    pub stop_notify: Arc<Notify>,
    pub join: tokio::task::JoinHandle<()>,
}

pub(crate) struct DrainActiveGuard {
    pub slot: Arc<Mutex<SessionSlot>>,
    pub armed: bool,
}

impl Drop for DrainActiveGuard {
    fn drop(&mut self) {
        if self.armed {
            let mut guard = self.slot.lock();
            guard.set_drain_active(false);
        }
    }
}

pub(crate) struct InFlightTurnGuard {
    pub slot: Arc<Mutex<SessionSlot>>,
    pub session_id: String,
}

impl Drop for InFlightTurnGuard {
    fn drop(&mut self) {
        let mut guard = self.slot.lock();
        guard.in_flight_turn_id = None;
        guard.in_flight_turn_settled = false;
        guard.in_flight_human_requester = None;
        guard.input_owner = None;
        guard.sync_work_hold(&self.session_id);
    }
}

#[derive(Debug, Clone)]
pub(crate) struct PendingNativeCompletion {
    pub turn_id: String,
    pub assistant_id: String,
    pub outcome: lody_kernel::TurnOutcome,
}

pub(crate) struct SessionSlot {
    pub state: SessionState,
    pub warm: Option<WarmLoroAgent>,
    pub idle_pump: Option<IdlePumpHandle>,
    pub subagent_batcher: crate::subagent_batcher::SubagentEventBatcher,
    pub drain_active: bool,
    pub drain_rescan_requested: bool,
    pub doc_repair_requested: bool,
    pub late_repair_cursor: Option<u64>,
    pub late_repair_awaiting_ids: std::collections::BTreeSet<String>,
    pub interrupt_cancel: bool,
    pub queued_inputs: usize,
    pub is_roost: bool,
    pub absorbed_turn_ids: Vec<String>,
    pub turn_cancel: CancellationToken,
    pub settling_mutex: Arc<tokio::sync::Mutex<()>>,
    pub steer_config_mutex: Arc<tokio::sync::Mutex<()>>,
    pub drain_wake: Arc<Notify>,
    pub history_sync_tx: watch::Sender<u64>,
    pub drain_active_tx: watch::Sender<bool>,
    pub cancel_waiters: Vec<oneshot::Sender<()>>,
    pub pending_perm_meta: BTreeMap<String, PendingPermMeta>,
    pub async_elicitations: BTreeMap<String, AsyncElicitationMeta>,
    /// Serialize publication with incoming answers, including retries that
    /// arrive before the first ACP delivery has returned its receipt.
    pub interaction_gate: Arc<tokio::sync::Mutex<()>>,
    pub interaction_receipts: std::collections::VecDeque<[u8; 32]>,
    pub was_grok_always_approve: bool,
    pub pending_native_completion: Option<PendingNativeCompletion>,
    pub native_watch_tx: watch::Sender<(NativeSessionActivity, bool)>,
    pub turn_generation_active: Option<Generation>,
    pub last_acp_failure: Option<lody_ports::AcpFailure>,
    pub active_assistant_id: Option<String>,
    pub in_flight_turn_id: Option<String>,
    /// True once the turn has an outcome (`SettlingCompleted` or a failed start), while
    /// `in_flight_turn_id` remains set for teardown guards until `InFlightTurnGuard` drops.
    pub in_flight_turn_settled: bool,
    pub in_flight_human_requester: Option<lody_ports::UserId>,
    /// Original assistant and user for a run with at least one owned input.
    /// The engine revalidates ownership on every durable transition.
    pub input_owner: Option<(String, String)>,
    pub pre_submit_canceled_turn_id: Option<String>,
    pub ownership_lost: bool,
    /// `stop_session_runtime` is cancelling this slot's turn and will evict it.
    pub stopping: bool,
    pub retire_lock: Arc<tokio::sync::Mutex<()>>,
    pub worktree_lease: Option<WorktreeLease>,
    pub resolved_workdir: Option<PathBuf>,
    pub turn_diff_baseline_rx:
        Option<tokio::sync::oneshot::Receiver<(lody_ports::TurnDiffBaseline, bool)>>,
    pub turn_file_evidence: crate::turn_file_evidence::TurnFileEvidenceCollector,
    pub cancel_drain_deadline_ms: Option<u64>,
    pub active_turn_config: Option<ActiveTurnConfig>,
    pub turn_input_configs: BTreeMap<String, Value>,
    pub tonbo_hold: Option<Arc<crate::tonbo_hold::TonboHoldManager>>,
    pub active_work_hold_id: Option<String>,
    pub last_activity_ms: Option<u64>,
    pub image_gen_active_calls: std::collections::BTreeSet<String>,
}

impl SessionSlot {
    pub(crate) fn new(
        session_id: &str,
        workspace_encrypted: bool,
        permission_timeout_ms: impl Into<Option<u64>>,
    ) -> Self {
        let mut state = SessionState::new(session_id, workspace_encrypted, 0);
        state.permission_timeout_ms = permission_timeout_ms.into();
        let (native_watch_tx, _) = watch::channel((NativeSessionActivity::Unsupported, false));
        let (drain_active_tx, _) = watch::channel(false);
        let (history_sync_tx, _) = watch::channel(0u64);
        Self {
            state,
            warm: None,
            idle_pump: None,
            subagent_batcher: crate::subagent_batcher::SubagentEventBatcher::default(),
            drain_active: false,
            drain_rescan_requested: false,
            doc_repair_requested: false,
            late_repair_cursor: None,
            late_repair_awaiting_ids: std::collections::BTreeSet::new(),
            interrupt_cancel: false,
            queued_inputs: 0,
            is_roost: false,
            absorbed_turn_ids: Vec::new(),
            turn_cancel: CancellationToken::new(),
            settling_mutex: Arc::new(tokio::sync::Mutex::new(())),
            steer_config_mutex: Arc::new(tokio::sync::Mutex::new(())),
            drain_wake: Arc::new(Notify::new()),
            history_sync_tx,
            drain_active_tx,
            cancel_waiters: Vec::new(),
            pending_perm_meta: BTreeMap::new(),
            async_elicitations: BTreeMap::new(),
            interaction_gate: Default::default(),
            interaction_receipts: Default::default(),
            was_grok_always_approve: false,
            pending_native_completion: None,
            native_watch_tx,
            turn_generation_active: None,
            last_acp_failure: None,
            active_assistant_id: None,
            in_flight_turn_id: None,
            in_flight_turn_settled: false,
            in_flight_human_requester: None,
            input_owner: None,
            pre_submit_canceled_turn_id: None,
            ownership_lost: false,
            stopping: false,
            retire_lock: Arc::new(tokio::sync::Mutex::new(())),
            worktree_lease: None,
            resolved_workdir: None,
            turn_diff_baseline_rx: None,
            turn_file_evidence: crate::turn_file_evidence::TurnFileEvidenceCollector::default(),
            cancel_drain_deadline_ms: None,
            active_turn_config: None,
            turn_input_configs: BTreeMap::new(),
            tonbo_hold: None,
            active_work_hold_id: None,
            last_activity_ms: None,
            image_gen_active_calls: std::collections::BTreeSet::new(),
        }
    }

    pub(crate) fn set_tonbo_hold(&mut self, hold: Arc<crate::tonbo_hold::TonboHoldManager>) {
        self.tonbo_hold = Some(hold);
    }

    pub(crate) fn sync_work_hold(&mut self, session_id: &str) {
        let Some(hold) = self.tonbo_hold.as_ref() else {
            return;
        };
        let desired = match &self.state.phase {
            SessionPhase::Preparing { invocation, .. }
            | SessionPhase::Settling { invocation, .. } => {
                Some(format!("turn:{session_id}:{}", invocation.turn_id))
            }
            SessionPhase::Running(running) => running
                .pending_permissions
                .is_empty()
                .then(|| format!("turn:{session_id}:{}", running.invocation.turn_id)),
            SessionPhase::Idle { .. } => {
                if self.ownership_lost {
                    None
                } else if let Some(tid) = self.in_flight_turn_id.as_ref() {
                    Some(format!("turn:{session_id}:{tid}"))
                } else if self
                    .state
                    .has_live_out_of_turn_work(self.state.last_observed_clock_ms)
                {
                    Some(format!("out-of-turn:{session_id}"))
                } else {
                    None
                }
            }
            SessionPhase::Archived => None,
        };
        if self.active_work_hold_id == desired {
            return;
        }
        let prev = self.active_work_hold_id.take();
        if let Some(next) = desired {
            hold.begin_work(next.clone());
            self.active_work_hold_id = Some(next);
        }
        if let Some(prev) = prev {
            hold.end_work(&prev);
        }
    }

    pub(crate) fn arm_cancel_drain_deadline(
        &mut self,
        now_mono: u64,
        cancel_drain_timeout: Duration,
    ) -> Option<u64> {
        if self.state.is_cancelling() {
            if self.cancel_drain_deadline_ms.is_none() {
                let drain_ms = u64::try_from(cancel_drain_timeout.as_millis()).unwrap_or(5_000);
                self.cancel_drain_deadline_ms = Some(now_mono.saturating_add(drain_ms));
            }
        } else {
            self.cancel_drain_deadline_ms = None;
        }
        self.cancel_drain_deadline_ms
    }
}

impl Drop for SessionSlot {
    fn drop(&mut self) {
        if let (Some(hold), Some(id)) = (&self.tonbo_hold, self.active_work_hold_id.take()) {
            hold.end_work(&id);
        }
    }
}

impl SessionSlot {
    pub(crate) fn set_drain_active(&mut self, active: bool) {
        self.drain_active = active;
        self.drain_active_tx.send_replace(active);
    }

    pub(crate) fn resolve_cancel_waiters(&mut self) {
        for waiter in self.cancel_waiters.drain(..) {
            let _sent = waiter.send(());
        }
    }

    pub(crate) async fn stop_idle_pump(slot: &Arc<Mutex<SessionSlot>>) {
        let pump = slot.lock().idle_pump.take();
        if let Some(p) = pump {
            p.stop_notify.notify_one();
            drop(p.join.await);
        }
    }

    pub(crate) fn has_live_async_elicitations(&self) -> bool {
        let Some(warm) = &self.warm else {
            return false;
        };
        if warm.exited.load(Ordering::SeqCst) {
            return false;
        }
        self.async_elicitations
            .values()
            .any(|entry| entry.agent_instance_id == warm.instance_id)
    }

    pub(crate) fn drain_async_elicitations_for_agent(
        &mut self,
        agent_instance_id: Option<&str>,
    ) -> Vec<(String, AsyncElicitationMeta)> {
        let keys: Vec<String> = self
            .async_elicitations
            .iter()
            .filter(|(_, entry)| agent_instance_id.is_none_or(|id| entry.agent_instance_id == id))
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|k| self.async_elicitations.remove(&k).map(|v| (k, v)))
            .collect()
    }

    pub(crate) async fn retire_warm_from_slot(
        slot: &Arc<Mutex<SessionSlot>>,
        expected_instance_id: Option<&str>,
    ) {
        let (pump, warm, drained_async) = {
            let mut guard = slot.lock();
            let matches = match expected_instance_id {
                Some(id) => guard.warm.as_ref().is_some_and(|w| w.instance_id == id),
                None => guard.warm.is_some(),
            };
            if !matches {
                return;
            }
            let warm = guard.warm.take();
            let drained_async = match (expected_instance_id, &warm) {
                (Some(id), _) => guard.drain_async_elicitations_for_agent(Some(id)),
                (None, _) => guard.drain_async_elicitations_for_agent(None),
            };
            (guard.idle_pump.take(), warm, drained_async)
        };
        if !drained_async.is_empty() {
            cancel_async_elicitations(drained_async).await;
        }
        if let Some(p) = pump {
            p.stop_notify.notify_one();
            drop(p.join.await);
        }
        if let Some(w) = warm {
            w.active_generation.store(0, Ordering::SeqCst);
            terminate_port_blocking(
                Arc::clone(&w.port),
                "loro_runner.drop_warm_terminate_join",
                "loro_runner.drop_warm_terminate",
            )
            .await;
        }
    }

    pub(crate) async fn retire_warm_from_slot_bounded(
        slot: &Arc<Mutex<SessionSlot>>,
        expected_instance_id: Option<&str>,
        timeout: Duration,
    ) {
        let (pump, warm, drained_async) = {
            let mut guard = slot.lock();
            let matches = match expected_instance_id {
                Some(id) => guard.warm.as_ref().is_some_and(|w| w.instance_id == id),
                None => guard.warm.is_some(),
            };
            if !matches {
                return;
            }
            let warm = guard.warm.take();
            let drained_async = match expected_instance_id {
                Some(id) => guard.drain_async_elicitations_for_agent(Some(id)),
                None => guard.drain_async_elicitations_for_agent(None),
            };
            (guard.idle_pump.take(), warm, drained_async)
        };
        if !drained_async.is_empty()
            && tokio::time::timeout(timeout, cancel_async_elicitations(drained_async))
                .await
                .is_err()
        {
            lody_telemetry::tracing::warn!(
                timeout_ms = timeout.as_millis() as u64,
                "loro_runner.cancel_async_elicitations timed out; continuing without blocking slot"
            );
        }
        if let Some(p) = pump {
            p.stop_notify.notify_one();
            drop(p.join.await);
        }
        if let Some(w) = warm {
            w.active_generation.store(0, Ordering::SeqCst);
            let port = Arc::clone(&w.port);
            let handle = tokio::task::spawn_blocking(move || port.terminate());
            match tokio::time::timeout(timeout, handle).await {
                Ok(join_res) => {
                    if let Some(res) = join_res.warn_on_err("loro_runner.drop_warm_terminate_join")
                    {
                        res.log_debug_if_err("loro_runner.drop_warm_terminate");
                    }
                }
                Err(_) => {
                    lody_telemetry::tracing::warn!(
                        timeout_ms = timeout.as_millis() as u64,
                        instance_id = %w.instance_id,
                        "loro_runner.drop_warm_terminate timed out; continuing without blocking slot"
                    );
                }
            }
        }
    }

    pub(crate) fn detach_warm_from_slot(slot: &Arc<Mutex<SessionSlot>>, agent_instance_id: &str) {
        let (pump, warm, drained_async) = {
            let mut guard = slot.lock();
            if guard
                .warm
                .as_ref()
                .is_none_or(|w| w.instance_id != agent_instance_id)
            {
                return;
            }
            let drained_async = guard.drain_async_elicitations_for_agent(Some(agent_instance_id));
            (guard.idle_pump.take(), guard.warm.take(), drained_async)
        };
        spawn_cancel_async_elicitations(drained_async);
        if let Some(p) = pump {
            p.stop_notify.notify_one();
            p.join.abort();
        }
        if let Some(w) = warm {
            w.active_generation.store(0, Ordering::SeqCst);
            spawn_background_port_terminate(
                Arc::clone(&w.port),
                "loro_runner.detach_agent_terminate_join",
                "loro_runner.detach_agent_terminate",
            );
        }
    }

    pub(crate) fn sync_warm_for_turn(
        &mut self,
        cwd: &Path,
        fallback_user_id: Option<&str>,
        expected_owner_user_id: Option<&str>,
        expected_session_id: &str,
        expected_machine_id: &str,
    ) {
        let credentials_stale = self.warm.as_ref().is_some_and(|warm| {
            crate::git_credential_broker::validate_warm_credentials(
                warm.credential_owner_user_id.as_deref(),
                warm.github_credential_lease.as_deref(),
                expected_session_id,
                expected_machine_id,
                expected_owner_user_id,
            )
            .is_err()
        });
        if let Some(warm) = &self.warm
            && (!warm.is_reusable() || warm.cwd != cwd || credentials_stale)
        {
            // Retire dead warm handle inside kernel phase if still cached.
            if let Some(w) = self.warm.take() {
                let drained_async = self.drain_async_elicitations_for_agent(Some(&w.instance_id));
                spawn_cancel_async_elicitations(drained_async);
                w.active_generation.store(0, Ordering::SeqCst);
                spawn_background_port_terminate(
                    Arc::clone(&w.port),
                    "loro_runner.dead_warm_terminate_join",
                    "loro_runner.dead_warm_terminate",
                );
            }
            if let SessionPhase::Idle { retained_turn, .. } = &self.state.phase {
                self.state.phase = SessionPhase::Idle {
                    retained_turn: retained_turn.clone(),
                    warm_agent: None,
                };
            }
        } else if let Some(warm) = &self.warm
            && let SessionPhase::Idle {
                retained_turn,
                warm_agent: None,
            } = &self.state.phase
        {
            let owner_uid = self.state.default_requester_user_id.clone();
            self.state.phase = SessionPhase::Idle {
                retained_turn: retained_turn.clone(),
                warm_agent: Some(WarmAgentHandle {
                    agent_instance_id: warm.instance_id.clone(),
                    adapter_id: warm.fingerprint.clone(),
                    mcp_selection_digest: warm.mcp_selection_digest.clone(),
                    owner_user_id: if owner_uid.is_empty() {
                        fallback_user_id.unwrap_or("local-host").to_string()
                    } else {
                        owner_uid
                    },
                    advertises_session_activity: warm.port.advertises_session_activity(),
                    reuse_policy: warm.reuse_policy,
                }),
            };
        }
    }
}

pub(crate) fn build_live_status_from_slot(
    slot_opt: Option<(WorkspaceId, Arc<Mutex<SessionSlot>>)>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    include_activity: bool,
    now_ms: u64,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
) -> SessionLiveStatus {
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
        guard.state.last_observed_clock_ms = now_ms;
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
            None => data_plane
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
        observed_at_ms: now_ms,
        reason,
        activity,
    }
}

pub(crate) enum LoroPendingExit {
    Done,
    Step(Box<KernelEvent>, &'static str),
    Settle {
        turn_id: String,
        generation: Generation,
        reason: TurnTerminalReason,
        outcome: TurnOutcome,
        finalization_ctx: FinalizationContext,
    },
}

pub(crate) fn compute_pending_exit(slot: &Arc<Mutex<SessionSlot>>) -> LoroPendingExit {
    let guard = slot.lock();
    match &guard.state.phase {
        SessionPhase::Idle { .. } | SessionPhase::Archived => LoroPendingExit::Done,
        SessionPhase::Preparing { .. } => LoroPendingExit::Step(
            Box::new(KernelEvent::CancelRequested {
                target_turn_id: None,
                pause_inbox: false,
                marker: None,
            }),
            if guard.turn_cancel.is_cancelled() {
                "exit_guard_preparing_cancel"
            } else {
                "exit_guard_preparing_abort"
            },
        ),
        SessionPhase::Running(r) => {
            if r.cancelling {
                LoroPendingExit::Step(
                    Box::new(KernelEvent::CancelDrainTimedOut {
                        generation: r.generation,
                    }),
                    "exit_guard_running_cancel_timeout",
                )
            } else {
                LoroPendingExit::Step(
                    Box::new(KernelEvent::AgentCrashed {
                        generation: r.generation,
                        code: "Turn exited unexpectedly while running".to_string(),
                    }),
                    "exit_guard_running_crash",
                )
            }
        }
        SessionPhase::Settling {
            invocation,
            generation,
            reason,
            outcome,
            finalization_ctx,
            ..
        } => LoroPendingExit::Settle {
            turn_id: invocation.turn_id.clone(),
            generation: *generation,
            reason: reason.clone(),
            outcome: *outcome,
            finalization_ctx: finalization_ctx.clone(),
        },
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn forward_loro_permission_reply(
    sink: &LoroHistorySink,
    perm_meta: &PendingPermMeta,
    port: Option<&Arc<dyn AcpSessionPort>>,
    ws: &WorkspaceId,
    session_id: &str,
    persist: bool,
    request_id: String,
    selected_option_id: Option<String>,
    cancelled: bool,
    notes: Option<String>,
    meta: Option<Value>,
    now_ms: u64,
) -> bool {
    // A history reply is already durable. Replacing it would erase client metadata.
    if persist {
        sink.resolve_permission_outcome(
            &perm_meta.owner.user_turn_id,
            &perm_meta.owner.assistant_id,
            &request_id,
            Some(&perm_meta.tool_call_id),
            &perm_meta.options,
            selected_option_id.as_deref(),
            cancelled,
            now_ms,
        )
        .await;
    }
    let Some(p) = port else {
        return false;
    };
    let p_owned = Arc::clone(p);
    let dec = PermissionDecision {
        request_id: request_id.clone(),
        selected_option_id: selected_option_id.clone(),
        cancelled,
        notes,
        meta,
    };
    let ok = matches!(
        tokio::task::spawn_blocking(move || p_owned.reply_permission(&dec)).await,
        Ok(Ok(()))
    );
    if ok {
        emit_parity_event(&ParityTraceEvent::PermissionResolved {
            workspace_id: ws.0.clone(),
            session_id: session_id.to_string(),
            request_id,
            option_id: selected_option_id.unwrap_or_else(|| "cancelled".to_string()),
        });
    }
    ok
}

fn is_grok_always_approve_enabled(config_options: &[Value]) -> bool {
    config_options.iter().any(|opt| {
        opt.get("id").and_then(Value::as_str) == Some("permission_mode")
            && opt.get("type").and_then(Value::as_str) == Some("select")
            && opt.get("currentValue").and_then(Value::as_str) == Some("always-approve")
    })
}

pub(crate) struct AutoApprovedPermission {
    pub request_id: String,
    pub perm_meta: PendingPermMeta,
    pub selected_option_id: Option<String>,
    pub cancelled: bool,
}

/// Collects and removes queued permissions that must auto-resolve when Grok transitions
/// `permission_mode` into `always-approve`. The caller in `loro_session_runner.rs` drives
/// `kernel::session::step()` (preserving I-5) and forwards replies via `forward_loro_permission_reply`.
pub(crate) fn collect_grok_always_approve_permissions(
    slot: &Arc<Mutex<SessionSlot>>,
    config_options: &Value,
) -> (Vec<AutoApprovedPermission>, Option<Arc<dyn AcpSessionPort>>) {
    let Some(opts) = config_options.as_array() else {
        return (Vec::new(), None);
    };
    let mut guard = slot.lock();
    let is_grok = guard.warm.as_ref().is_some_and(|w| w.is_builtin_grok);
    if !is_grok {
        guard.was_grok_always_approve = false;
        return (Vec::new(), None);
    }
    let now_always = is_grok_always_approve_enabled(opts);
    let entered = now_always && !guard.was_grok_always_approve;
    // Unrelated config updates must not drain requests queued while already in always-approve.
    guard.was_grok_always_approve = now_always;
    if !entered {
        return (Vec::new(), None);
    }
    let keys: Vec<String> = guard.pending_perm_meta.keys().cloned().collect();
    let mut items = Vec::new();
    for request_id in keys {
        let Some(perm_meta) = guard.pending_perm_meta.get(&request_id).cloned() else {
            continue;
        };
        let req = serde_json::json!({ "options": perm_meta.options });
        let Some(outcome) = lody_agent::quirks::grok::auto_permission_outcome(opts, &req, true)
        else {
            continue;
        };
        let (selected_option_id, cancelled) =
            if outcome.get("outcome").and_then(Value::as_str) == Some("selected") {
                (
                    outcome
                        .get("optionId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    false,
                )
            } else {
                (None, true)
            };
        guard.pending_perm_meta.remove(&request_id);
        items.push(AutoApprovedPermission {
            request_id,
            perm_meta,
            selected_option_id,
            cancelled,
        });
    }
    let port = guard.warm.as_ref().map(|w| Arc::clone(&w.port));
    (items, port)
}

/// The last storage and slot check happens inside the provider worker.
/// Only a verified cancellation can settle without invoking the provider.
pub(crate) enum InputCallDenied {
    Canceled,
    Unverified,
}

pub(crate) enum DispatchPromptOutcome {
    Started,
    Withheld,
    RetryPreEvent(&'static str, Vec<KernelEvent>),
    FailedDropWarm(&'static str, Vec<KernelEvent>),
    FailedKeepWarm(&'static str, Vec<KernelEvent>),
}

async fn resolve_prompt_machine_owner(
    sink: &LoroHistorySink,
    meta: &LoroMetaSessionInfo,
    turn: &LoroPendingUserTurn,
    workspace_encrypted: bool,
) -> Option<String> {
    if workspace_encrypted
        || !turn
            .input_blocks
            .iter()
            .any(|b| matches!(b["type"].as_str(), Some("local_attachment" | "image")))
    {
        return None;
    }
    // The session creator need not be the owner of the machine holding the file.
    let dp = Arc::clone(&sink.data_plane);
    let ws = sink.workspace_id.clone();
    let key = format!("machine-{}", meta.machine_id);
    tokio::task::spawn_blocking(move || {
        dp.flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", &key, "ownerUserId"])
    })
    .await
    .warn_on_err("loro_runner.attachment_owner_join")?
    .warn_on_err("loro_runner.attachment_owner")??
    .as_str()
    .map(ToOwned::to_owned)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn dispatch_loro_prompt_to_port(
    port: Arc<dyn AcpSessionPort>,
    attachments: &Arc<dyn SessionAttachmentPort>,
    sink: &LoroHistorySink,
    meta: &LoroMetaSessionInfo,
    turn: &LoroPendingUserTurn,
    trusted_local_paths: &std::collections::BTreeSet<std::path::PathBuf>,
    slot: &Arc<Mutex<SessionSlot>>,
    generation: Generation,
    workspace_encrypted: bool,
    replay_prompt_text: Option<&str>,
    goal_control: Option<&lody_ports::AcpGoalPromptControl>,
    decorations: &crate::prompt_provenance::TurnPromptDecorations,
    input_guard: Option<impl FnOnce() -> Result<(), InputCallDenied> + Send + 'static>,
) -> DispatchPromptOutcome {
    let workspace_id = &sink.workspace_id;
    let session_id = sink.session_id.as_str();
    let turn_id = turn.turn_id.as_str();
    lody_telemetry::tracing::debug!(
        workspace_id = %workspace_id.0,
        session_id,
        turn_id,
        generation = generation.0,
        step = "dispatch_prompt_enter",
        "turn_dispatch_step"
    );
    let machine_owner_user_id =
        resolve_prompt_machine_owner(sink, meta, turn, workspace_encrypted).await;
    let send_res = match build_loro_prompt_blocks_with_decorations(
        attachments,
        workspace_id,
        session_id,
        turn,
        workspace_encrypted,
        machine_owner_user_id.as_deref(),
        trusted_local_paths,
        decorations,
    )
    .await
    {
        Ok(mut prompt_blocks) => {
            prepend_agent_switch_replay_block(&mut prompt_blocks, replay_prompt_text);
            if meta.acp_session_id.is_none()
                && meta.parent_session_id.is_none()
                && goal_control.is_none()
            {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    session_id,
                    turn_id,
                    generation = generation.0,
                    step = "read_project_run_start",
                    "turn_dispatch_step"
                );
                if let Ok(Some(run)) = crate::project_group::read_project_run(
                    &sink.data_plane,
                    workspace_id,
                    session_id,
                )
                .await
                {
                    prompt_blocks.push(lody_ports::AcpPromptBlock::Text {
                        text: run.prompt_context(),
                    });
                }
            }
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                session_id,
                turn_id,
                generation = generation.0,
                block_count = prompt_blocks.len(),
                step = "apply_config_options_start",
                "turn_dispatch_step"
            );
            let rejected =
                crate::turn_robustness::apply_turn_config_options_with_warnings(&port, turn).await;
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                session_id,
                turn_id,
                generation = generation.0,
                rejected_count = rejected.len(),
                step = "apply_config_options_done",
                "turn_dispatch_step"
            );
            let effective_agent_type = turn
                .agent_type
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(meta.agent_type.as_str());
            let warning_keys = crate::turn_robustness::filter_user_visible_config_warnings(
                effective_agent_type,
                turn,
                &rejected,
            );
            if !warning_keys.is_empty() {
                crate::turn_robustness::record_config_warning_notice(
                    sink,
                    &turn.turn_id,
                    &warning_keys,
                )
                .await;
            }
            slot.lock().active_turn_config = Some(ActiveTurnConfig::from_turn(turn));
            let port_send = Arc::clone(&port);
            let goal_control_owned = goal_control.cloned();
            let log_ws = workspace_id.0.clone();
            let log_sid = session_id.to_owned();
            let log_tid = turn_id.to_owned();
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id.0,
                session_id,
                turn_id,
                generation = generation.0,
                has_input_guard = input_guard.is_some(),
                step = "send_prompt_blocking_spawn",
                "turn_dispatch_step"
            );
            match tokio::task::spawn_blocking(move || {
                if let Some(check) = input_guard {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %log_ws,
                        session_id = %log_sid,
                        turn_id = %log_tid,
                        generation = generation.0,
                        step = "input_guard_check_start",
                        "turn_dispatch_step"
                    );
                    check()?;
                }
                lody_telemetry::tracing::debug!(
                    workspace_id = %log_ws,
                    session_id = %log_sid,
                    turn_id = %log_tid,
                    generation = generation.0,
                    step = "send_prompt_blocks_start",
                    "turn_dispatch_step"
                );
                let out = match goal_control_owned.as_ref() {
                    Some(control) => crate::session_goal::send_goal_prompt_to_port(
                        &port_send,
                        control,
                        &prompt_blocks,
                    ),
                    None => port_send.send_prompt_blocks(&prompt_blocks),
                };
                lody_telemetry::tracing::debug!(
                    workspace_id = %log_ws,
                    session_id = %log_sid,
                    turn_id = %log_tid,
                    generation = generation.0,
                    ok = out.is_ok(),
                    step = "send_prompt_blocks_done",
                    "turn_dispatch_step"
                );
                Ok(out)
            })
            .await
            {
                Ok(Ok(result)) => result,
                Ok(Err(InputCallDenied::Unverified)) => return DispatchPromptOutcome::Withheld,
                Ok(Err(InputCallDenied::Canceled)) => Err(PortError::new(
                    PortErrorKind::Conflict,
                    "Turn canceled before dispatch",
                )
                .with_acp_failure(lody_ports::AcpFailure::TurnCancelled)),
                Err(err) => Err(PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        Err(err) => Err(err),
    };
    let Err(err) = send_res else {
        slot.lock().turn_generation_active = Some(generation);
        return DispatchPromptOutcome::Started;
    };
    let (can_retry, already_cancelling) = {
        let mut guard = slot.lock();
        guard.last_acp_failure = err.acp_failure().cloned();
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
    match disp {
        PromptFailureDisposition::Cancelled => {
            DispatchPromptOutcome::RetryPreEvent("prompt_send_cancelled", events)
        }
        PromptFailureDisposition::RetryPreEvent => {
            DispatchPromptOutcome::RetryPreEvent("stale_acp_pre_event_retry", events)
        }
        PromptFailureDisposition::Failed {
            keep_warm_agent: true,
            ..
        } => DispatchPromptOutcome::FailedKeepWarm("prompt_send_failed", events),
        PromptFailureDisposition::Failed {
            keep_warm_agent: false,
            ..
        } => DispatchPromptOutcome::FailedDropWarm("prompt_send_failed", events),
    }
}

pub(crate) enum LoroTurnLoopExit {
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
    Archived,
    Shutdown,
}

pub(crate) enum RunningAcpEventStep {
    Permission {
        request_id: String,
        tool_call_id: String,
        title: String,
        kind: Option<String>,
        options: Vec<Value>,
        meta: Option<Value>,
    },
    Events {
        flush_text: bool,
        flush_thought: bool,
        events: Vec<KernelEvent>,
    },
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn translate_running_acp_event(
    ev: AcpInboundEvent,
    slot: &Arc<Mutex<SessionSlot>>,
    generation: Generation,
    workspace_encrypted: bool,
    workspace_id: &str,
    session_id: &str,
    now_ms: u64,
) -> RunningAcpEventStep {
    let mut flush_text = false;
    let mut flush_thought = false;
    let mut events = Vec::new();
    match ev {
        AcpInboundEvent::MessageChunk { text }
        | AcpInboundEvent::PhasedMessageChunk { text, .. } => {
            flush_thought = true;
            events.push(KernelEvent::AgentOutputChunk {
                generation,
                text,
                observed_at_ms: now_ms,
            });
        }
        AcpInboundEvent::ThoughtChunk { text } => {
            flush_text = true;
            events.push(KernelEvent::AgentThoughtChunk {
                generation,
                text,
                observed_at_ms: now_ms,
            });
        }
        AcpInboundEvent::ToolStatus {
            tool_call_id,
            title,
            status,
        } => {
            flush_text = true;
            flush_thought = true;
            events.push(KernelEvent::AgentToolStatus {
                generation,
                tool_call_id,
                title,
                status,
            });
        }
        AcpInboundEvent::ToolCallDetail {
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
            slot.lock().turn_file_evidence.record_tool_call_detail(
                &tool_call_id,
                &status,
                kind.as_deref(),
                raw_input.as_ref(),
                raw_output.as_ref(),
                content.as_ref(),
                meta.as_ref(),
                &locations,
            );
            flush_text = true;
            flush_thought = true;
            events.push(KernelEvent::AgentToolCallDetail {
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
            flush_text = true;
            flush_thought = true;
            events.push(KernelEvent::AgentPlanUpdated {
                generation,
                entries,
                observed_at_ms: now_ms,
            });
        }
        AcpInboundEvent::PermissionRequest {
            request_id,
            tool_call_id,
            title,
            kind,
            options,
            meta,
        } => {
            return RunningAcpEventStep::Permission {
                request_id,
                tool_call_id,
                title,
                kind,
                options,
                meta,
            };
        }
        AcpInboundEvent::SessionActivity { activity } => {
            events.push(KernelEvent::AgentNativeActivityUpdated {
                generation,
                activity: map_native_activity(activity),
            });
        }
        AcpInboundEvent::AvailableCommandsUpdated { commands } => {
            events.push(KernelEvent::AgentAvailableCommandsUpdated {
                generation,
                commands: Value::Array(commands),
            });
        }
        AcpInboundEvent::ConfigOptionsUpdated { config_options } => {
            events.push(KernelEvent::AgentConfigOptionsUpdated {
                generation,
                config_options: Value::Array(config_options),
            });
        }
        AcpInboundEvent::GoalUpdated { .. }
        | AcpInboundEvent::SessionTitleUpdated { .. }
        | AcpInboundEvent::SubagentEvent { .. }
        | AcpInboundEvent::ContextWindowUsageUpdated { .. }
        | AcpInboundEvent::SessionUsageUpdated { .. }
        | AcpInboundEvent::ImageGenerationBegin { .. }
        | AcpInboundEvent::ImageGenerationEnd { .. }
        | AcpInboundEvent::InlineImageChunk { .. }
        | AcpInboundEvent::RateLimitsUpdated { .. } => {}
        AcpInboundEvent::PromptAccepted => {
            events.push(KernelEvent::AgentPromptAccepted { generation });
        }
        AcpInboundEvent::PromptFinished { stop_reason } => {
            flush_text = true;
            flush_thought = true;
            let already_cancelling = slot.lock().state.is_cancelling();
            if stop_reason == "cancelled" && !already_cancelling {
                events.push(KernelEvent::CancelRequested {
                    target_turn_id: None,
                    pause_inbox: false,
                    marker: None,
                });
            }
            events.push(KernelEvent::AgentPromptFinished { generation });
        }
        AcpInboundEvent::PromptFailed { message, failure } => {
            flush_text = true;
            flush_thought = true;
            let (can_retry, already_cancelling) = {
                let mut guard = slot.lock();
                guard.last_acp_failure = failure.clone();
                let retry = matches!(
                    &guard.state.phase,
                    SessionPhase::Running(r) if r.can_retry_stale_acp_before_events(workspace_encrypted)
                );
                (retry, guard.state.is_cancelling())
            };
            let (_, mapped) = prompt_failure_kernel_events(
                failure.as_ref(),
                &message,
                can_retry,
                already_cancelling,
                generation,
                workspace_id,
                session_id,
                "loro_runner.acp_prompt_failed",
            );
            events.extend(mapped);
        }
        AcpInboundEvent::ProcessExited {
            exit_code,
            prompt_was_in_flight,
        } => {
            flush_text = true;
            flush_thought = true;
            let (can_retry, is_cancelling) = {
                let guard = slot.lock();
                if let Some(w) = guard.warm.as_ref() {
                    w.exited.store(true, Ordering::SeqCst);
                }
                let retry = matches!(
                    &guard.state.phase,
                    SessionPhase::Running(r) if r.can_retry_stale_acp_before_events(workspace_encrypted)
                );
                (retry, guard.state.is_cancelling())
            };
            if prompt_was_in_flight && can_retry {
                events.push(KernelEvent::AgentDisconnectedBeforeEvents { generation });
            } else if is_cancelling || !prompt_was_in_flight {
                events.push(KernelEvent::AgentPromptFinished { generation });
            } else {
                events.push(KernelEvent::AgentCrashed {
                    generation,
                    code: format!("ACP process exited unexpectedly (code: {exit_code:?})"),
                });
            }
        }
    }
    RunningAcpEventStep::Events {
        flush_text,
        flush_thought,
        events,
    }
}

pub(crate) struct PersistentAcpSink {
    tx: mpsc::UnboundedSender<TaggedAcpEvent>,
    active_generation: Arc<AtomicU64>,
}

impl PersistentAcpSink {
    pub(crate) fn new(
        tx: mpsc::UnboundedSender<TaggedAcpEvent>,
        active_generation: Arc<AtomicU64>,
    ) -> Arc<Self> {
        Arc::new(Self {
            tx,
            active_generation,
        })
    }
}

impl AcpEventSink for PersistentAcpSink {
    fn on_acp_event(&self, event: AcpInboundEvent) {
        let generation = Generation(self.active_generation.load(Ordering::SeqCst));
        self.tx
            .send(TaggedAcpEvent::new(generation, event))
            .log_trace_if_err("loro_runner.acp_event_send");
    }
}

/// Returns `true` when an ACP inbound event belongs to a specific prompt turn
/// and must be discarded if its tagged generation differs from the active turn.
pub(crate) fn is_turn_scoped_acp_event(event: &AcpInboundEvent) -> bool {
    matches!(
        event,
        AcpInboundEvent::MessageChunk { .. }
            | AcpInboundEvent::PhasedMessageChunk { .. }
            | AcpInboundEvent::InlineImageChunk { .. }
            | AcpInboundEvent::ImageGenerationBegin { .. }
            | AcpInboundEvent::ImageGenerationEnd { .. }
            | AcpInboundEvent::ThoughtChunk { .. }
            | AcpInboundEvent::ToolStatus { .. }
            | AcpInboundEvent::ToolCallDetail { .. }
            | AcpInboundEvent::PlanUpdated { .. }
            | AcpInboundEvent::PermissionRequest { .. }
            | AcpInboundEvent::PromptAccepted
            | AcpInboundEvent::PromptFinished { .. }
            | AcpInboundEvent::PromptFailed { .. }
    )
}

/// Spawns non-blocking background termination for a detached ACP port so callers
/// never block on slow child process teardown while holding turn/slot progression.
pub(crate) fn spawn_background_port_terminate(
    port: Arc<dyn AcpSessionPort>,
    join_label: &'static str,
    err_label: &'static str,
) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        drop(handle.spawn(async move {
            terminate_port_blocking(port, join_label, err_label).await;
        }));
    } else {
        drop(std::thread::spawn(move || {
            port.terminate().log_debug_if_err(err_label);
        }));
    }
}

/// Terminates an ACP port on Tokio's blocking thread pool and logs any failure.
pub(crate) async fn terminate_port_blocking(
    port: Arc<dyn AcpSessionPort>,
    join_label: &'static str,
    err_label: &'static str,
) {
    if let Some(res) = tokio::task::spawn_blocking(move || port.terminate())
        .await
        .warn_on_err(join_label)
    {
        res.log_debug_if_err(err_label);
    }
}

/// Executes non-streaming history/tool/config kernel actions shared by both the
/// SQLite `SessionActor` and `LoroSessionRunner`. Unhandled actions are returned
/// to the caller for runner-specific dispatch.
pub(crate) async fn execute_shared_sink_action(
    sink: &dyn SessionHistorySink,
    assistant_id: &str,
    now_ms: u64,
    action: KernelAction,
) -> Option<KernelAction> {
    match action {
        KernelAction::AppendAssistantOutput { turn_id, text } => {
            sink.append_assistant_text(&turn_id, assistant_id, &text)
                .await;
            None
        }
        KernelAction::AppendAssistantThought { turn_id, text } => {
            sink.append_assistant_thought(&turn_id, assistant_id, &text)
                .await;
            None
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
            None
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
            None
        }
        KernelAction::RecordPlanUpdate { turn_id, entries } => {
            sink.upsert_plan(&turn_id, assistant_id, entries).await;
            None
        }
        KernelAction::PersistSessionRuntimeConfig {
            available_commands,
            config_options,
        } => {
            sink.persist_runtime_config(available_commands, config_options)
                .await;
            None
        }
        other => Some(other),
    }
}

/// Exhaustively routes all `KernelAction` variants for `LoroSessionRunner`,
/// executing common sink/presence/completion actions immediately and returning
/// only the context-specific variant when caller orchestration is required.
pub(crate) enum LoroActionStep {
    Done,
    PrepareNewAgent {
        generation: Generation,
    },
    ReuseWarmAgent {
        generation: Generation,
    },
    RetireAgent {
        agent_instance_id: String,
    },
    DetachAgentBackgroundCleanup {
        agent_instance_id: String,
    },
    PublishRunningPresence {
        reason: PresencePublishReason,
    },
    StartAgentPrompt {
        generation: Generation,
    },
    AppendAssistantOutput {
        turn_id: String,
        text: String,
    },
    AppendAssistantThought {
        turn_id: String,
        text: String,
    },
    PublishPermissionPrompt,
    ForwardPermissionReply {
        request_id: String,
        selected_option_id: Option<String>,
        cancelled: bool,
    },
    CancelPendingPermission {
        turn_id: String,
        request_id: String,
    },
    SendAgentSteer {
        generation: Generation,
        steer_turn_id: String,
        prompt_text: String,
    },
    SteerRejected {
        reason: &'static str,
    },
    InterruptAgent,
    BeginSettling {
        turn_id: String,
        generation: Generation,
        reason: TurnTerminalReason,
        outcome: TurnOutcome,
        finalization_ctx: FinalizationContext,
    },
    FinalizeTurn {
        turn_id: String,
        reason: TurnTerminalReason,
        outcome: TurnOutcome,
    },
}

pub(crate) async fn execute_or_classify_loro_action(
    sink: &LoroHistorySink,
    clock: &Arc<dyn ClockPort>,
    default_assistant_id: Option<&str>,
    buffer_streaming: bool,
    action: KernelAction,
) -> LoroActionStep {
    let now_ms = clock.now_epoch_ms().as_u64();
    match action {
        KernelAction::AppendAssistantOutput { turn_id, text } if buffer_streaming => {
            LoroActionStep::AppendAssistantOutput { turn_id, text }
        }
        KernelAction::AppendAssistantThought { turn_id, text } if buffer_streaming => {
            LoroActionStep::AppendAssistantThought { turn_id, text }
        }
        KernelAction::AppendAssistantOutput { turn_id, text } => {
            let owned_aid;
            let aid = match default_assistant_id {
                Some(a) => a,
                None => {
                    owned_aid = format!("assistant-{turn_id}");
                    &owned_aid
                }
            };
            sink.append_assistant_text(&turn_id, aid, &text).await;
            LoroActionStep::Done
        }
        KernelAction::AppendAssistantThought { turn_id, text } => {
            let owned_aid;
            let aid = match default_assistant_id {
                Some(a) => a,
                None => {
                    owned_aid = format!("assistant-{turn_id}");
                    &owned_aid
                }
            };
            sink.append_assistant_thought(&turn_id, aid, &text).await;
            LoroActionStep::Done
        }
        act @ (KernelAction::RecordToolStatus { .. }
        | KernelAction::RecordToolCallDetail { .. }
        | KernelAction::RecordPlanUpdate { .. }
        | KernelAction::PersistSessionRuntimeConfig { .. }) => {
            let aid = default_assistant_id.unwrap_or("");
            let sink_ref: &dyn SessionHistorySink = sink;
            drop(execute_shared_sink_action(sink_ref, aid, now_ms, act).await);
            LoroActionStep::Done
        }
        KernelAction::ClearRunningPresence => {
            sink.set_idle_meta_and_presence(now_ms, false).await;
            LoroActionStep::Done
        }
        KernelAction::PersistEarlyCancelOutcome { turn_id, .. } => {
            sink.persist_user_turn_outcome(&turn_id, "canceled", false)
                .await;
            LoroActionStep::Done
        }
        KernelAction::CompleteNativeBackgroundWork {
            turn_id,
            interrupted,
        } => {
            execute_native_completion_sink(sink, clock, &turn_id, interrupted).await;
            LoroActionStep::Done
        }
        KernelAction::PrepareNewAgent { generation, .. } => {
            LoroActionStep::PrepareNewAgent { generation }
        }
        KernelAction::ReuseWarmAgent { generation, .. } => {
            LoroActionStep::ReuseWarmAgent { generation }
        }
        KernelAction::RetireAgent { agent_instance_id } => {
            LoroActionStep::RetireAgent { agent_instance_id }
        }
        KernelAction::DetachAgentBackgroundCleanup { agent_instance_id } => {
            LoroActionStep::DetachAgentBackgroundCleanup { agent_instance_id }
        }
        KernelAction::PublishRunningPresence { reason } => {
            LoroActionStep::PublishRunningPresence { reason }
        }
        KernelAction::StartAgentPrompt { generation, .. } => {
            LoroActionStep::StartAgentPrompt { generation }
        }
        KernelAction::PublishPermissionPrompt { .. } => LoroActionStep::PublishPermissionPrompt,
        KernelAction::ForwardPermissionReply {
            request_id,
            selected_option_id,
            cancelled,
            ..
        } => LoroActionStep::ForwardPermissionReply {
            request_id,
            selected_option_id,
            cancelled,
        },
        KernelAction::CancelPendingPermission {
            turn_id,
            request_id,
            ..
        } => LoroActionStep::CancelPendingPermission {
            turn_id,
            request_id,
        },
        KernelAction::SendAgentSteer {
            generation,
            steer_turn_id,
            prompt_text,
        } => LoroActionStep::SendAgentSteer {
            generation,
            steer_turn_id,
            prompt_text,
        },
        KernelAction::SteerRejected { reason, .. } => LoroActionStep::SteerRejected { reason },
        KernelAction::InterruptAgent { .. } => LoroActionStep::InterruptAgent,
        KernelAction::BeginSettling {
            turn_id,
            generation,
            reason,
            outcome,
            finalization_ctx,
        } => LoroActionStep::BeginSettling {
            turn_id,
            generation,
            reason,
            outcome,
            finalization_ctx,
        },
        KernelAction::FinalizeTurn {
            turn_id,
            reason,
            outcome,
        } => LoroActionStep::FinalizeTurn {
            turn_id,
            reason,
            outcome,
        },
        KernelAction::InputRejected { .. }
        | KernelAction::ChildSessionAdmitted { .. }
        | KernelAction::ChildSessionRejected { .. } => LoroActionStep::Done,
    }
}

pub(crate) fn map_idle_acp_event_to_kernel(
    ev: AcpInboundEvent,
    generation: Generation,
    now_ms: u64,
    mark_exited: impl FnOnce(),
) -> Option<KernelEvent> {
    match ev {
        AcpInboundEvent::SessionActivity { activity } => {
            Some(KernelEvent::AgentNativeActivityUpdated {
                generation,
                activity: map_native_activity(activity),
            })
        }
        AcpInboundEvent::AvailableCommandsUpdated { commands } => {
            Some(KernelEvent::AgentAvailableCommandsUpdated {
                generation,
                commands: Value::Array(commands),
            })
        }
        AcpInboundEvent::ConfigOptionsUpdated { config_options } => {
            Some(KernelEvent::AgentConfigOptionsUpdated {
                generation,
                config_options: Value::Array(config_options),
            })
        }
        AcpInboundEvent::ProcessExited { exit_code, .. } => {
            mark_exited();
            Some(KernelEvent::NativeWorkProcessExited {
                generation,
                exit_code,
            })
        }
        AcpInboundEvent::MessageChunk { text }
        | AcpInboundEvent::PhasedMessageChunk { text, .. } => Some(KernelEvent::AgentOutputChunk {
            generation,
            text,
            observed_at_ms: now_ms,
        }),
        AcpInboundEvent::ThoughtChunk { text } => Some(KernelEvent::AgentThoughtChunk {
            generation,
            text,
            observed_at_ms: now_ms,
        }),
        AcpInboundEvent::ToolCallDetail {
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
        } => Some(KernelEvent::AgentToolCallDetail {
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
        }),
        AcpInboundEvent::PlanUpdated { entries } => Some(KernelEvent::AgentPlanUpdated {
            generation,
            entries,
            observed_at_ms: now_ms,
        }),
        AcpInboundEvent::ToolStatus { .. }
        | AcpInboundEvent::PermissionRequest { .. }
        | AcpInboundEvent::GoalUpdated { .. }
        | AcpInboundEvent::SessionTitleUpdated { .. }
        | AcpInboundEvent::RateLimitsUpdated { .. }
        | AcpInboundEvent::SubagentEvent { .. }
        | AcpInboundEvent::ContextWindowUsageUpdated { .. }
        | AcpInboundEvent::SessionUsageUpdated { .. }
        | AcpInboundEvent::ImageGenerationBegin { .. }
        | AcpInboundEvent::ImageGenerationEnd { .. }
        | AcpInboundEvent::InlineImageChunk { .. }
        | AcpInboundEvent::PromptAccepted
        | AcpInboundEvent::PromptFinished { .. }
        | AcpInboundEvent::PromptFailed { .. } => None,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn launch_loro_acp_session_port_with_policy(
    deps: Arc<DaemonDependencies>,
    cfg_owned: AgentConfigRecord,
    managed_profile: Option<crate::managed_profile::ResolvedManagedProfile>,
    cwd_owned: PathBuf,
    mcp_mounts: Vec<McpServerMount>,
    resume_owned: Option<String>,
    session_config: Option<lody_ports::AcpSessionStartupConfig>,
    sink_for_spawn: Arc<dyn AcpEventSink>,
    strict_resume: bool,
    gitlab_config_entries: Vec<(String, String)>,
    git_identity_patch: crate::git_identity::GitIdentityEnvPatch,
    github_cred_launch: Option<crate::gh_shim::GithubSessionEnvLaunch>,
    identity: lody_env::AgentSessionIdentity,
) -> Result<Arc<dyn AcpSessionPort>, PortError> {
    let launched = tokio::task::spawn_blocking(move || {
        crate::managed_profile::launch_acp_session_with_profile(
            &deps,
            &cfg_owned,
            &cwd_owned,
            mcp_mounts,
            managed_profile.as_ref(),
            |spec| {
                git_identity_patch.apply_to_map(&mut spec.env);
                if let Some(gh) = &github_cred_launch {
                    gh.apply(&mut spec.env).map_err(|e| {
                        PortError::from_source(
                            PortErrorKind::Internal,
                            format!("non-owner shell isolation failed: {e}"),
                            e,
                        )
                    })?;
                }
                if !gitlab_config_entries.is_empty() {
                    let overlay =
                        lody_env::append_git_config_env_overlay(&spec.env, &gitlab_config_entries);
                    spec.env.extend(overlay);
                    spec.env
                        .insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
                }
                spec.resume_session_id = resume_owned;
                spec.session_config = session_config;
                identity.apply(&mut spec.env);
                Ok(())
            },
            |spec| {
                if strict_resume {
                    deps.acp.launch_session_strict_resume(spec, sink_for_spawn)
                } else {
                    deps.acp.launch_session(spec, sink_for_spawn)
                }
            },
        )
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, format!("{e}")))??;
    Ok(Arc::from(launched))
}

pub(crate) async fn cancel_pending_permissions_for_settling(
    sink: &dyn SessionHistorySink,
    clock: &Arc<dyn ClockPort>,
    turn_id: &str,
    assistant_id: &str,
    pending_perms: Vec<(String, Option<PendingPermMeta>)>,
    port_for_cancel: Option<Arc<dyn AcpSessionPort>>,
) {
    let now_ms = clock.now_epoch_ms().as_u64();
    for (req_id, meta) in pending_perms {
        let (turn_id, assistant_id) = meta.as_ref().map_or((turn_id, assistant_id), |meta| {
            (
                meta.owner.user_turn_id.as_str(),
                meta.owner.assistant_id.as_str(),
            )
        });
        sink.resolve_permission_outcome(
            turn_id,
            assistant_id,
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
                        meta: None,
                    })
                })
                .await,
            );
        }
    }
}

pub(crate) async fn drain_loro_acp_turn(
    rx_arc: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<TaggedAcpEvent>>>,
    generation: Generation,
    cancel_drain_timeout: Duration,
) {
    let wait_res = tokio::time::timeout(cancel_drain_timeout, async {
        let mut rx = rx_arc.lock().await;
        while let Some(tagged) = rx.recv().await {
            let (ev_gen, event) = tagged.into_parts();
            if matches!(event, AcpInboundEvent::ProcessExited { .. }) {
                break;
            }
            if ev_gen == generation
                && matches!(
                    event,
                    AcpInboundEvent::PromptFinished { .. } | AcpInboundEvent::PromptFailed { .. }
                )
            {
                break;
            }
        }
    })
    .await;
    drop(wait_res);
}

pub(crate) async fn dp_read_session_control(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    sid: String,
) -> Option<LoroSessionControlSnapshot> {
    tokio::task::spawn_blocking(move || dp.read_loro_session_control(&ws, &sid))
        .await
        .ok()
        .and_then(Result::ok)
}

pub(crate) async fn dp_read_pending_turns(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    sid: String,
) -> PortResult<Vec<LoroPendingUserTurn>> {
    match tokio::task::spawn_blocking(move || dp.read_pending_loro_session_turns(&ws, &sid)).await {
        Ok(res) => res,
        Err(err) => Err(PortError::new(PortErrorKind::Internal, err.to_string())),
    }
}

pub(crate) async fn dp_lookup_owned_session_meta(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    sid: String,
    mid: String,
) -> PortResult<Option<LoroMetaSessionInfo>> {
    match tokio::task::spawn_blocking(move || dp.read_session_meta_entry(&ws, &sid)).await {
        Ok(Ok(opt)) => Ok(opt.filter(|info| info.machine_id == mid)),
        Ok(Err(err)) => Err(err),
        Err(err) => Err(PortError::new(PortErrorKind::Internal, err.to_string())),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn dp_promote_first_queued(
    dp: Arc<dyn DataPlaneSyncPort>,
    ws: WorkspaceId,
    sid: String,
    is_roost: bool,
    new_turn_id: String,
    ts: String,
    now_ms: Option<u64>,
    expected_user_turn_id: Option<String>,
) -> PortResult<Option<String>> {
    match tokio::task::spawn_blocking(move || {
        dp.mutate_loro_session_doc(
            &ws,
            &sid,
            is_roost,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id,
                timestamp: ts,
                now_ms,
                expected_user_turn_id,
            },
        )
    })
    .await
    {
        Ok(Ok(opt)) => Ok(opt),
        Ok(Err(err)) => {
            lody_telemetry::tracing::warn!(
                error = %err,
                "failed promoting queued inbox message"
            );
            Err(err)
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                error = %err,
                "promote queued inbox task join failed"
            );
            Err(PortError::new(PortErrorKind::Internal, err.to_string()))
        }
    }
}

pub(crate) struct WarmAgentSpawnRequest<'a> {
    pub deps: &'a Arc<DaemonDependencies>,
    pub mcp_endpoint: &'a Arc<RwLock<Option<McpHttpEndpointConfig>>>,
    pub mcp_stdio_mount_builder: Option<&'a Arc<McpStdioMountBuilder>>,
    pub warm_agent_seq: &'a AtomicU64,
    pub shutdown_token: &'a CancellationToken,
    pub workspace_id: &'a WorkspaceId,
    pub identity: &'a lody_env::AgentSessionIdentity,
    pub cfg: &'a AgentConfigRecord,
    pub managed_profile: Option<&'a crate::managed_profile::ResolvedManagedProfile>,
    pub cwd: &'a Path,
    pub fingerprint: &'a str,
    pub external_mcp_mounts: &'a [McpServerMount],
    pub mcp_relay_leases: Vec<Arc<dyn std::any::Any + Send + Sync>>,
    pub mcp_selection_digest: &'a str,
    pub gitlab_config_entries: &'a [(String, String)],
    pub git_identity_patch: &'a crate::git_identity::GitIdentityEnvPatch,
    pub github_cred_launch: Option<&'a crate::gh_shim::GithubSessionEnvLaunch>,
    pub credential_owner_user_id: Option<&'a str>,
    pub resume_session_id: Option<&'a str>,
    pub session_config: Option<lody_ports::AcpSessionStartupConfig>,
    pub generation: Generation,
    pub slot: &'a Arc<Mutex<SessionSlot>>,
}

pub(crate) async fn install_warm_acp_port(
    req: &WarmAgentSpawnRequest<'_>,
    port: Arc<dyn AcpSessionPort>,
    active_generation: Arc<AtomicU64>,
    ev_rx: mpsc::UnboundedReceiver<TaggedAcpEvent>,
    reuse_policy: lody_kernel::WarmAgentReusePolicy,
) -> Result<WarmAgentHandle, String> {
    let seq = req.warm_agent_seq.fetch_add(1, Ordering::Relaxed);
    let instance_id = format!("loro-warm-{seq}");
    let exited = Arc::new(AtomicBool::new(false));
    let installed = {
        let mut guard = req.slot.lock();
        let still_preparing = !req.shutdown_token.is_cancelled()
            && matches!(
                &guard.state.phase,
                SessionPhase::Preparing { generation: g, .. } if *g == req.generation
            );
        if still_preparing {
            guard.was_grok_always_approve = false;
            guard.warm = Some(WarmLoroAgent {
                instance_id: instance_id.clone(),
                fingerprint: req.fingerprint.to_string(),
                mcp_selection_digest: req.mcp_selection_digest.to_string(),
                cwd: req.cwd.to_path_buf(),
                port: Arc::clone(&port),
                active_generation: Arc::clone(&active_generation),
                events_rx: Arc::new(tokio::sync::Mutex::new(ev_rx)),
                exited,
                is_builtin_grok: req.cfg.cli_type == "builtin" && req.cfg.agent_type == "grok",
                reuse_policy,
                github_credential_lease: req
                    .github_cred_launch
                    .and_then(|g| g.lease.as_ref().map(Arc::clone)),
                credential_owner_user_id: req
                    .credential_owner_user_id
                    .map(ToOwned::to_owned)
                    .or_else(|| {
                        req.github_cred_launch
                            .and_then(|g| g.bound_owner_user_id.clone())
                    }),
                _mcp_relay_leases: req.mcp_relay_leases.clone(),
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
        let guard = req.slot.lock();
        if guard.state.default_requester_user_id.is_empty() {
            "local-host".to_string()
        } else {
            guard.state.default_requester_user_id.clone()
        }
    };
    Ok(WarmAgentHandle {
        agent_instance_id: instance_id,
        adapter_id: req.fingerprint.to_string(),
        mcp_selection_digest: req.mcp_selection_digest.to_string(),
        owner_user_id: requester_uid,
        advertises_session_activity: port.advertises_session_activity(),
        reuse_policy,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn cancel_drain_stops_at_its_own_terminal_and_keeps_the_next_turn_in_order() {
        let (tx, rx) = mpsc::unbounded_channel();
        let rx = Arc::new(tokio::sync::Mutex::new(rx));
        let active = Arc::new(AtomicU64::new(1));
        let sink = PersistentAcpSink::new(tx, Arc::clone(&active));
        let terminal = || AcpInboundEvent::PromptFinished {
            stop_reason: "cancelled".into(),
        };
        sink.on_acp_event(terminal());
        active.store(2, Ordering::SeqCst);
        sink.on_acp_event(AcpInboundEvent::MessageChunk {
            text: "stale".into(),
        });
        sink.on_acp_event(terminal());
        active.store(3, Ordering::SeqCst);
        let next = [
            AcpInboundEvent::ThoughtChunk {
                text: "thinking".into(),
            },
            AcpInboundEvent::ToolStatus {
                tool_call_id: "next".into(),
                title: "read".into(),
                status: "completed".into(),
            },
            AcpInboundEvent::MessageChunk {
                text: "reply".into(),
            },
        ];
        for event in &next {
            sink.on_acp_event(event.clone());
        }
        active.store(0, Ordering::SeqCst);
        drain_loro_acp_turn(Arc::clone(&rx), Generation(2), Duration::from_secs(1)).await;
        let mut rx = rx.lock().await;
        for expected in next {
            assert_eq!(
                rx.try_recv().unwrap().into_parts(),
                (Generation(3), expected)
            );
        }
        assert!(rx.is_empty());
    }
}
