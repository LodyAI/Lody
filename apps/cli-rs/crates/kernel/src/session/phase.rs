#![forbid(unsafe_code)]

use crate::inbox::{InboxAdmitOutcome, InboxState};
use crate::session::dispatch::QueuePromotionAllocator;
use crate::session::finalize::{FinalizationContext, TurnOutcome};
use crate::session::output::{AcpOutputObservation, is_visible_acp_update, is_visible_text};
use crate::session::policy::{
    DEFAULT_PERMISSION_TIMEOUT_MS, can_accept_steer, effective_permission_timeout_ms,
};
use crate::turn::{
    BufferedTurnOutput, ChildDelegationState, ChildRejectReason, PendingPermissionRequest,
    RunningTurnState, SteerFlightState,
};
use crate::types::{
    DelegatedReceipt, FrozenTurnInvocation, Generation, LATE_STREAM_ACTIVITY_TTL_MS,
    NativeSessionActivity, PresencePublishReason, RetainedTurn, SteerOutcome, TurnTerminalReason,
    WarmAgentHandle,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionLiveSnapshot {
    pub state: &'static str,
    pub turn_started_at: Option<u64>,
    pub last_output_at: Option<u64>,
    pub current_action: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum SessionPhase {
    Idle {
        retained_turn: Option<RetainedTurn>,
        warm_agent: Option<WarmAgentHandle>,
    },
    Preparing {
        invocation: FrozenTurnInvocation,
        generation: Generation,
        started_at_ms: u64,
        user_turn_durable: bool,
        stale_acp_retries_used: u8,
        prior_warm_agent: Option<WarmAgentHandle>,
    },
    Running(Box<RunningTurnState>),
    Settling {
        invocation: FrozenTurnInvocation,
        agent: Option<WarmAgentHandle>,
        generation: Generation,
        started_at_ms: u64,
        reason: TurnTerminalReason,
        outcome: TurnOutcome,
        finalization_ctx: FinalizationContext,
    },
    Archived,
}

impl SessionPhase {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Idle { .. } => "idle",
            Self::Preparing { .. } => "preparing",
            Self::Running(_) => "running",
            Self::Settling { .. } => "settling",
            Self::Archived => "archived",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionState {
    pub session_id: String,
    pub workspace_encrypted: bool,
    #[serde(default)]
    pub permission_timeout_ms: Option<u64>,
    pub has_worktree_or_project: bool,
    pub is_delegated_child: bool,
    pub default_requester_user_id: String,
    pub default_adapter_id: String,
    pub default_mcp_selection_digest: String,
    pub next_generation: Generation,
    pub last_observed_clock_ms: u64,
    pub last_output_at_ms: Option<u64>,
    pub native_activity: NativeSessionActivity,
    pub durable_user_turn_ids: BTreeSet<String>,
    pub seen_cancel_markers: BTreeSet<String>,
    pub inbox: InboxState,
    pub child_delegation: ChildDelegationState,
    pub promotion_allocator: QueuePromotionAllocator,
    pub phase: SessionPhase,
}

impl SessionState {
    pub fn new(session_id: impl Into<String>, workspace_encrypted: bool, depth: u8) -> Self {
        Self {
            session_id: session_id.into(),
            workspace_encrypted,
            permission_timeout_ms: DEFAULT_PERMISSION_TIMEOUT_MS,
            has_worktree_or_project: false,
            is_delegated_child: depth > 0,
            default_requester_user_id: String::new(),
            default_adapter_id: "default".to_string(),
            default_mcp_selection_digest: String::new(),
            next_generation: Generation(1),
            last_observed_clock_ms: 0,
            last_output_at_ms: None,
            native_activity: NativeSessionActivity::Unsupported,
            durable_user_turn_ids: BTreeSet::new(),
            seen_cancel_markers: BTreeSet::new(),
            inbox: InboxState::default(),
            child_delegation: ChildDelegationState::with_depth(depth),
            promotion_allocator: QueuePromotionAllocator::default(),
            phase: SessionPhase::Idle {
                retained_turn: None,
                warm_agent: None,
            },
        }
    }

    pub fn has_live_out_of_turn_work(&self, now_ms: u64) -> bool {
        let SessionPhase::Idle {
            retained_turn,
            warm_agent: Some(_),
        } = &self.phase
        else {
            return false;
        };
        match self.native_activity {
            NativeSessionActivity::Running | NativeSessionActivity::Background => true,
            NativeSessionActivity::Idle | NativeSessionActivity::RequiresAction => false,
            NativeSessionActivity::Unsupported => retained_turn
                .as_ref()
                .and_then(|r| r.late_activity_until_ms)
                .is_some_and(|until| now_ms < until),
        }
    }

    pub fn is_gc_protected(&self, now_ms: u64) -> bool {
        !matches!(
            self.phase,
            SessionPhase::Idle { .. } | SessionPhase::Archived
        ) || self.has_live_out_of_turn_work(now_ms)
            || matches!(
                (&self.phase, self.native_activity),
                (
                    SessionPhase::Idle {
                        warm_agent: Some(_),
                        ..
                    },
                    NativeSessionActivity::RequiresAction
                )
            )
    }

    pub fn is_busy(&self) -> bool {
        !matches!(
            self.phase,
            SessionPhase::Idle { .. } | SessionPhase::Archived
        )
    }

    pub fn is_archived(&self) -> bool {
        matches!(self.phase, SessionPhase::Archived)
    }

    pub fn is_cancelling(&self) -> bool {
        match &self.phase {
            SessionPhase::Running(r) => r.cancelling,
            SessionPhase::Settling {
                outcome: TurnOutcome::Canceled,
                ..
            }
            | SessionPhase::Archived => true,
            _ => false,
        }
    }

    /// Generation of the warm agent performing live out-of-turn work, if any.
    fn live_out_of_turn_generation(&self, now_ms: u64) -> Option<Generation> {
        if !self.has_live_out_of_turn_work(now_ms) {
            return None;
        }
        match &self.phase {
            SessionPhase::Idle {
                retained_turn: Some(r),
                warm_agent: Some(_),
            } => Some(r.generation),
            SessionPhase::Idle {
                retained_turn: None,
                warm_agent: Some(_),
            } => self
                .next_generation
                .0
                .checked_sub(1)
                .filter(|&g| g > 0)
                .map(Generation),
            _ => None,
        }
    }

    /// Returns `true` if `requested_turn_id` targets the active turn or live out-of-turn work.
    /// Blank targets never match; `Idle { retained_turn: None }` accepts any non-blank target while live.
    pub fn cancel_target_matches(&self, requested_turn_id: &str) -> bool {
        match &self.phase {
            SessionPhase::Preparing { invocation, .. } => {
                turn_id_matches_target(&invocation.turn_id, requested_turn_id)
            }
            SessionPhase::Running(r) => {
                turn_id_matches_target(&r.invocation.turn_id, requested_turn_id)
            }
            SessionPhase::Settling { invocation, .. } => {
                turn_id_matches_target(&invocation.turn_id, requested_turn_id)
            }
            SessionPhase::Idle {
                retained_turn: Some(r),
                ..
            } => {
                self.has_live_out_of_turn_work(self.last_observed_clock_ms)
                    && turn_id_matches_target(&r.invocation.turn_id, requested_turn_id)
            }
            SessionPhase::Idle {
                retained_turn: None,
                ..
            } => {
                !requested_turn_id.trim().is_empty()
                    && self.has_live_out_of_turn_work(self.last_observed_clock_ms)
            }
            SessionPhase::Archived => false,
        }
    }

    pub fn has_pending_permission(&self, request_id: &str) -> bool {
        match &self.phase {
            SessionPhase::Running(r) => r.pending_permissions.contains_key(request_id),
            _ => false,
        }
    }

    pub fn earliest_permission_deadline_ms(&self) -> Option<u64> {
        let SessionPhase::Running(r) = &self.phase else {
            return None;
        };
        r.pending_permissions
            .values()
            .filter_map(|p| p.deadline_ms)
            .min()
    }

    pub fn live_snapshot(&self) -> SessionLiveSnapshot {
        match &self.phase {
            SessionPhase::Idle { warm_agent, .. } => {
                if self.has_live_out_of_turn_work(self.last_observed_clock_ms) {
                    SessionLiveSnapshot {
                        state: "running",
                        turn_started_at: None,
                        last_output_at: self.last_output_at_ms,
                        current_action: Some("running".to_string()),
                    }
                } else if warm_agent.is_some()
                    && self.native_activity == NativeSessionActivity::RequiresAction
                {
                    SessionLiveSnapshot {
                        state: "waiting",
                        turn_started_at: None,
                        last_output_at: self.last_output_at_ms,
                        current_action: Some("waiting_permission".to_string()),
                    }
                } else {
                    SessionLiveSnapshot {
                        state: "idle",
                        turn_started_at: None,
                        last_output_at: self.last_output_at_ms,
                        current_action: None,
                    }
                }
            }
            SessionPhase::Archived => SessionLiveSnapshot {
                state: "idle",
                turn_started_at: None,
                last_output_at: self.last_output_at_ms,
                current_action: None,
            },
            SessionPhase::Preparing { started_at_ms, .. } => SessionLiveSnapshot {
                state: "initializing",
                turn_started_at: Some(*started_at_ms),
                last_output_at: Some(*started_at_ms),
                current_action: Some("initializing".to_string()),
            },
            SessionPhase::Running(running) => {
                if running.pending_permissions.is_empty() {
                    SessionLiveSnapshot {
                        state: "running",
                        turn_started_at: Some(running.started_at_ms),
                        last_output_at: Some(running.last_output_at_ms),
                        current_action: running.current_action.clone(),
                    }
                } else {
                    SessionLiveSnapshot {
                        state: "waiting",
                        turn_started_at: Some(running.started_at_ms),
                        last_output_at: Some(running.last_output_at_ms),
                        current_action: Some("waiting_permission".to_string()),
                    }
                }
            }
            SessionPhase::Settling { started_at_ms, .. } => SessionLiveSnapshot {
                state: "settling",
                turn_started_at: Some(*started_at_ms),
                last_output_at: self.last_output_at_ms,
                current_action: Some("settling".to_string()),
            },
        }
    }

    fn allocate_generation(&mut self) -> Generation {
        let current = self.next_generation;
        self.next_generation = current.next();
        current
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum KernelEvent {
    SubmitInput {
        invocation: FrozenTurnInvocation,
    },
    EnqueueDelegationReceipt {
        receipt: DelegatedReceipt,
    },
    ReconcileEndedInboxClaim {
        turn_id: String,
    },
    UserTurnBecameDurable {
        turn_id: String,
    },
    AgentPrepared {
        generation: Generation,
        agent: WarmAgentHandle,
    },
    AgentPrepareFailed {
        generation: Generation,
        code: String,
    },
    AgentDisconnectedBeforeEvents {
        generation: Generation,
    },
    AgentOutputChunk {
        generation: Generation,
        text: String,
        observed_at_ms: u64,
    },
    AgentThoughtChunk {
        generation: Generation,
        text: String,
        observed_at_ms: u64,
    },
    AgentNonTextOutput {
        generation: Generation,
        observed_at_ms: u64,
    },
    AgentToolStatus {
        generation: Generation,
        tool_call_id: String,
        title: String,
        status: String,
    },
    AgentToolCallDetail {
        generation: Generation,
        tool_call_id: String,
        title: Option<String>,
        status: String,
        kind: Option<String>,
        raw_input: Option<Value>,
        raw_output: Option<Value>,
        content: Option<Value>,
        #[serde(default)]
        meta: Option<Value>,
        #[serde(default)]
        locations: Vec<Value>,
        #[serde(default)]
        tool_name: Option<String>,
        observed_at_ms: u64,
    },
    AgentPlanUpdated {
        generation: Generation,
        entries: Vec<Value>,
        observed_at_ms: u64,
    },
    AgentNativeActivityUpdated {
        generation: Generation,
        activity: NativeSessionActivity,
    },
    NativeWorkProcessExited {
        generation: Generation,
        exit_code: Option<i32>,
    },
    AgentAvailableCommandsUpdated {
        generation: Generation,
        commands: Value,
    },
    AgentConfigOptionsUpdated {
        generation: Generation,
        config_options: Value,
    },
    AdvanceClock {
        now_ms: u64,
    },
    AgentRequestedPermission {
        generation: Generation,
        request_id: String,
        tool_call_id: String,
        requested_at_ms: u64,
        auto_resolve_at_ms: Option<u64>,
    },
    UserRepliedPermission {
        request_id: String,
        selected_option_id: Option<String>,
        cancelled: bool,
    },
    HoldPendingPermission {
        request_id: String,
    },
    RequestSteer {
        invocation: FrozenTurnInvocation,
    },
    SteerVerdictReceived {
        generation: Generation,
        outcome: SteerOutcome,
    },
    AgentPromptAccepted {
        generation: Generation,
    },
    AgentPromptFinished {
        generation: Generation,
    },
    AgentCrashed {
        generation: Generation,
        code: String,
    },
    AgentTurnFailed {
        generation: Generation,
        code: String,
    },
    CancelDrainTimedOut {
        generation: Generation,
    },
    SettlingCompleted {
        generation: Generation,
    },
    SettlingTimedOut {
        generation: Generation,
    },
    CancelRequested {
        target_turn_id: Option<String>,
        pause_inbox: bool,
        marker: Option<String>,
    },
    RequestChildSessionCreate {
        child_session_id: String,
    },
    ArchiveRequested,
    ShutdownRequested,
    RecoverAfterCrash,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum KernelAction {
    InputRejected {
        turn_id: String,
        outcome: InboxAdmitOutcome,
    },
    PrepareNewAgent {
        turn_id: String,
        adapter_id: String,
        mcp_selection_digest: String,
        generation: Generation,
    },
    ReuseWarmAgent {
        turn_id: String,
        agent_instance_id: String,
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
    ClearRunningPresence,
    StartAgentPrompt {
        turn_id: String,
        prompt_text: String,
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
    RecordToolStatus {
        turn_id: String,
        tool_call_id: String,
        title: String,
        status: String,
    },
    RecordToolCallDetail {
        turn_id: String,
        tool_call_id: String,
        title: Option<String>,
        status: String,
        kind: Option<String>,
        raw_input: Option<Value>,
        raw_output: Option<Value>,
        content: Option<Value>,
        #[serde(default)]
        meta: Option<Value>,
        #[serde(default)]
        locations: Vec<Value>,
        #[serde(default)]
        tool_name: Option<String>,
    },
    RecordPlanUpdate {
        turn_id: String,
        entries: Vec<Value>,
    },
    PublishPermissionPrompt {
        turn_id: String,
        request_id: String,
        tool_call_id: String,
        #[serde(default)]
        deadline_ms: Option<u64>,
    },
    ForwardPermissionReply {
        generation: Generation,
        request_id: String,
        selected_option_id: Option<String>,
        cancelled: bool,
    },
    CancelPendingPermission {
        turn_id: String,
        request_id: String,
        generation: Generation,
    },
    SendAgentSteer {
        generation: Generation,
        steer_turn_id: String,
        prompt_text: String,
    },
    SteerRejected {
        steer_turn_id: String,
        reason: &'static str,
    },
    InterruptAgent {
        generation: Generation,
    },
    PersistEarlyCancelOutcome {
        turn_id: String,
        pause_inbox: bool,
    },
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
    CompleteNativeBackgroundWork {
        turn_id: String,
        interrupted: bool,
    },
    PersistSessionRuntimeConfig {
        available_commands: Option<Value>,
        config_options: Option<Value>,
    },
    ChildSessionAdmitted {
        child_session_id: String,
        child_depth: u8,
    },
    ChildSessionRejected {
        child_session_id: String,
        reason: ChildRejectReason,
    },
}

fn begin_invocation_from_idle(
    state: &mut SessionState,
    warm_agent: Option<WarmAgentHandle>,
    invocation: FrozenTurnInvocation,
    actions: &mut Vec<KernelAction>,
) {
    state.default_requester_user_id = invocation.requester_user_id.clone();
    state.default_adapter_id = invocation.adapter_id.clone();
    state.default_mcp_selection_digest = invocation.mcp_selection_digest.clone();

    let generation = state.allocate_generation();
    let started_at_ms = state.last_observed_clock_ms;
    state.last_output_at_ms = Some(started_at_ms);
    let user_turn_durable = state.durable_user_turn_ids.contains(&invocation.turn_id);

    match warm_agent {
        Some(agent) if agent.compatible_with(&invocation) => {
            let agent_id = agent.agent_instance_id.clone();
            state.phase = SessionPhase::Preparing {
                invocation: invocation.clone(),
                generation,
                started_at_ms,
                user_turn_durable,
                stale_acp_retries_used: 0,
                prior_warm_agent: Some(agent),
            };
            actions.push(KernelAction::ReuseWarmAgent {
                turn_id: invocation.turn_id,
                agent_instance_id: agent_id,
                generation,
            });
        }
        Some(incompatible) => {
            state.native_activity = NativeSessionActivity::Unsupported;
            actions.push(KernelAction::RetireAgent {
                agent_instance_id: incompatible.agent_instance_id,
            });
            state.phase = SessionPhase::Preparing {
                invocation: invocation.clone(),
                generation,
                started_at_ms,
                user_turn_durable,
                stale_acp_retries_used: 0,
                prior_warm_agent: None,
            };
            actions.push(KernelAction::PrepareNewAgent {
                turn_id: invocation.turn_id,
                adapter_id: invocation.adapter_id,
                mcp_selection_digest: invocation.mcp_selection_digest,
                generation,
            });
        }
        None => {
            state.native_activity = NativeSessionActivity::Unsupported;
            state.phase = SessionPhase::Preparing {
                invocation: invocation.clone(),
                generation,
                started_at_ms,
                user_turn_durable,
                stale_acp_retries_used: 0,
                prior_warm_agent: None,
            };
            actions.push(KernelAction::PrepareNewAgent {
                turn_id: invocation.turn_id,
                adapter_id: invocation.adapter_id,
                mcp_selection_digest: invocation.mcp_selection_digest,
                generation,
            });
        }
    }
}

fn take_phase(phase: &mut SessionPhase) -> SessionPhase {
    std::mem::replace(
        phase,
        SessionPhase::Idle {
            retained_turn: None,
            warm_agent: None,
        },
    )
}

fn maybe_dispatch_when_idle(state: &mut SessionState, actions: &mut Vec<KernelAction>) {
    if !matches!(state.phase, SessionPhase::Idle { .. }) {
        return;
    }

    if state.has_live_out_of_turn_work(state.last_observed_clock_ms)
        && !state.inbox.has_runnable_human_entry()
    {
        return;
    }

    if let Some(next) = state.inbox.claim_next_for_execution(
        &state.session_id,
        &state.default_requester_user_id,
        &state.default_adapter_id,
        &state.default_mcp_selection_digest,
        state.workspace_encrypted,
    ) {
        let warm = match take_phase(&mut state.phase) {
            SessionPhase::Idle { warm_agent, .. } => warm_agent,
            _ => None,
        };
        begin_invocation_from_idle(state, warm, next, actions);
    }
}

fn flush_buffered_outputs(running: &mut RunningTurnState, actions: &mut Vec<KernelAction>) {
    let turn_id = running.invocation.turn_id.clone();
    for item in running.buffered_outputs.drain(..) {
        match item {
            BufferedTurnOutput::TextChunk { text } => {
                actions.push(KernelAction::AppendAssistantOutput {
                    turn_id: turn_id.clone(),
                    text,
                });
            }
            BufferedTurnOutput::ThoughtChunk { text } => {
                actions.push(KernelAction::AppendAssistantThought {
                    turn_id: turn_id.clone(),
                    text,
                });
            }
            BufferedTurnOutput::ToolStatus {
                tool_call_id,
                title,
                status,
            } => {
                actions.push(KernelAction::RecordToolStatus {
                    turn_id: turn_id.clone(),
                    tool_call_id,
                    title,
                    status,
                });
            }
            BufferedTurnOutput::ToolCallDetail {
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
                actions.push(KernelAction::RecordToolCallDetail {
                    turn_id: turn_id.clone(),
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
                });
            }
            BufferedTurnOutput::PlanUpdate { entries } => {
                actions.push(KernelAction::RecordPlanUpdate {
                    turn_id: turn_id.clone(),
                    entries,
                });
            }
        }
    }
}

fn drain_pending_permissions_cancelled(
    running: &mut RunningTurnState,
    actions: &mut Vec<KernelAction>,
) -> bool {
    if running.pending_permissions.is_empty() {
        return false;
    }
    let pending = std::mem::take(&mut running.pending_permissions);
    let turn_id = running.invocation.turn_id.clone();
    let generation = running.generation;
    for req_id in pending.into_keys() {
        actions.push(KernelAction::CancelPendingPermission {
            turn_id: turn_id.clone(),
            request_id: req_id,
            generation,
        });
    }
    true
}

fn cancel_all_pending_permissions(running: &mut RunningTurnState, actions: &mut Vec<KernelAction>) {
    let _had_pending = drain_pending_permissions_cancelled(running, actions);
}

struct FinishRunningDisposition {
    detach_agent: bool,
    reason: TurnTerminalReason,
    outcome: TurnOutcome,
    early_persisted: bool,
    flush_outputs: bool,
}

fn retire_in_flight_steer(state: &mut SessionState, steer_flight: SteerFlightState) {
    if let SteerFlightState::WaitingVerdict { replacement } = steer_flight {
        state.inbox.mark_uncertain_and_retire(&replacement.turn_id);
    }
}

fn finish_running(
    state: &mut SessionState,
    mut running: RunningTurnState,
    disp: FinishRunningDisposition,
    actions: &mut Vec<KernelAction>,
) {
    if disp.flush_outputs && running.user_turn_durable {
        flush_buffered_outputs(&mut running, actions);
    }
    let had_pending = drain_pending_permissions_cancelled(&mut running, actions);
    let RunningTurnState {
        invocation,
        agent,
        generation,
        started_at_ms,
        prompt_started,
        produced_visible_output,
        steer_flight,
        ..
    } = running;
    retire_in_flight_steer(state, steer_flight);
    let settling_agent = if disp.detach_agent {
        state.native_activity = NativeSessionActivity::Unsupported;
        actions.push(KernelAction::DetachAgentBackgroundCleanup {
            agent_instance_id: agent.agent_instance_id,
        });
        None
    } else {
        Some(agent)
    };
    let turn_id = invocation.turn_id.clone();
    let ctx = build_finalization_ctx(
        state,
        produced_visible_output,
        prompt_started,
        had_pending,
        disp.outcome,
        disp.early_persisted,
    );
    state.phase = SessionPhase::Settling {
        invocation,
        agent: settling_agent,
        generation,
        started_at_ms,
        reason: disp.reason.clone(),
        outcome: disp.outcome,
        finalization_ctx: ctx.clone(),
    };
    actions.push(KernelAction::BeginSettling {
        turn_id,
        generation,
        reason: disp.reason,
        outcome: disp.outcome,
        finalization_ctx: ctx,
    });
}

fn build_finalization_ctx(
    state: &SessionState,
    has_visible_output: bool,
    prompt_started: bool,
    has_pending_permissions: bool,
    outcome: TurnOutcome,
    cancel_outcome_already_persisted: bool,
) -> FinalizationContext {
    let has_native_background_work = matches!(outcome, TurnOutcome::Completed)
        && matches!(
            state.native_activity,
            NativeSessionActivity::Running
                | NativeSessionActivity::RequiresAction
                | NativeSessionActivity::Background
        );
    FinalizationContext {
        has_visible_output,
        prompt_started,
        has_pending_permissions,
        has_native_background_work,
        has_worktree_or_project: state.has_worktree_or_project,
        is_delegated_child: state.is_delegated_child,
        is_encrypted_workspace: state.workspace_encrypted,
        cancel_outcome_already_persisted,
    }
}

fn warm_generation_matches(phase: &SessionPhase, generation: Generation) -> bool {
    match phase {
        SessionPhase::Preparing { generation: g, .. } => *g == generation,
        SessionPhase::Running(r) => r.generation == generation,
        SessionPhase::Settling { generation: g, .. } => *g == generation,
        SessionPhase::Idle {
            retained_turn: Some(r),
            warm_agent: Some(_),
        } => r.generation == generation,
        SessionPhase::Idle {
            warm_agent: Some(_),
            ..
        } => true,
        _ => false,
    }
}

/// Returns `true` when `requested_turn_id` targets `active_turn_id`.
///
/// Callers may identify a turn by its user turn ID (`<id>`) or its assistant
/// history entry ID (`assistant-<id>` or `assistant:<id>`).
pub fn turn_id_matches_target(active_turn_id: &str, requested_turn_id: &str) -> bool {
    let active = active_turn_id.trim();
    let requested = requested_turn_id.trim();
    if active.is_empty() || requested.is_empty() {
        return false;
    }
    if active == requested {
        return true;
    }
    let matches_prefixed = |base: &str, candidate: &str| {
        candidate
            .strip_prefix("assistant-")
            .or_else(|| candidate.strip_prefix("assistant:"))
            == Some(base)
    };
    matches_prefixed(active, requested) || matches_prefixed(requested, active)
}

/// Normalizes a cancel marker (`lastCanceledTurn` or `cancelId`) into a canonical deduplication key.
pub fn canonical_cancel_marker(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("cancel-request:") {
        let id = rest.trim();
        if id.is_empty() {
            return None;
        }
        Some(format!("cancel-request:{id}"))
    } else {
        Some(trimmed.to_string())
    }
}

/// Converts a `cancelId` into the `"cancel-request:<id>"` deduplication key.
pub fn cancel_id_to_marker(cancel_id: &str) -> Option<String> {
    let trimmed = cancel_id.trim();
    if trimmed.is_empty() {
        None
    } else if trimmed.starts_with("cancel-request:") {
        canonical_cancel_marker(trimmed)
    } else {
        Some(format!("cancel-request:{trimmed}"))
    }
}

/// Pure deterministic session transition. Accept either an owned state or an
/// exclusive borrow so a streaming runner need not copy the prompt and inbox.
pub fn step<S: std::borrow::BorrowMut<SessionState>>(
    mut state: S,
    event: KernelEvent,
) -> (S, Vec<KernelAction>) {
    let actions = apply_event(state.borrow_mut(), event);
    (state, actions)
}

fn apply_event(state: &mut SessionState, event: KernelEvent) -> Vec<KernelAction> {
    let mut actions = Vec::new();

    if matches!(state.phase, SessionPhase::Archived) {
        match event {
            KernelEvent::SubmitInput { invocation } => {
                actions.push(KernelAction::InputRejected {
                    turn_id: invocation.turn_id,
                    outcome: InboxAdmitOutcome::RejectedRetiredId,
                });
            }
            KernelEvent::RequestSteer { invocation } => {
                actions.push(KernelAction::SteerRejected {
                    steer_turn_id: invocation.turn_id,
                    reason: "session_archived",
                });
            }
            KernelEvent::RequestChildSessionCreate { child_session_id } => {
                actions.push(KernelAction::ChildSessionRejected {
                    child_session_id,
                    reason: ChildRejectReason::CollaborationStopped,
                });
            }
            _ => {}
        }
        return actions;
    }

    match event {
        KernelEvent::SubmitInput { invocation } => {
            let turn_id = invocation.turn_id.clone();
            let outcome = state.inbox.admit(invocation, state.workspace_encrypted);
            if matches!(
                outcome,
                InboxAdmitOutcome::RejectedRetiredId
                    | InboxAdmitOutcome::RejectedUnsignedEncryptedInput
            ) {
                actions.push(KernelAction::InputRejected { turn_id, outcome });
                return actions;
            }
            maybe_dispatch_when_idle(state, &mut actions);
        }
        KernelEvent::EnqueueDelegationReceipt { receipt } => {
            if state.inbox.push_receipt(&state.session_id, receipt) {
                maybe_dispatch_when_idle(state, &mut actions);
            }
        }
        KernelEvent::ReconcileEndedInboxClaim { turn_id } => {
            if state.inbox.settle_ended_claim(&turn_id) {
                actions.push(KernelAction::FinalizeTurn {
                    turn_id,
                    reason: TurnTerminalReason::StartupInterruptedUnknown,
                    outcome: TurnOutcome::Interrupted,
                });
                maybe_dispatch_when_idle(state, &mut actions);
            }
        }
        KernelEvent::UserTurnBecameDurable { turn_id } => {
            state.durable_user_turn_ids.insert(turn_id.clone());
            match &mut state.phase {
                SessionPhase::Preparing {
                    invocation,
                    user_turn_durable,
                    ..
                } if invocation.turn_id == turn_id => {
                    *user_turn_durable = true;
                }
                SessionPhase::Running(running) if running.invocation.turn_id == turn_id => {
                    running.user_turn_durable = true;
                    flush_buffered_outputs(running, &mut actions);
                }
                _ => {}
            }
        }
        KernelEvent::AgentPrepared { generation, agent } => match take_phase(&mut state.phase) {
            SessionPhase::Preparing {
                invocation,
                generation: expected_gen,
                started_at_ms,
                user_turn_durable,
                stale_acp_retries_used,
                prior_warm_agent,
            } if expected_gen == generation => {
                state.native_activity = if !agent.advertises_session_activity {
                    NativeSessionActivity::Unsupported
                } else if prior_warm_agent.is_some()
                    && !matches!(state.native_activity, NativeSessionActivity::Unsupported)
                {
                    state.native_activity
                } else {
                    NativeSessionActivity::Idle
                };
                state.inbox.mark_submitted(&invocation.turn_id);
                let prompt_text = invocation.prompt_text.clone();
                let turn_id = invocation.turn_id.clone();
                let presence_reason = if stale_acp_retries_used > 0 {
                    PresencePublishReason::StaleAcpRecovery
                } else {
                    PresencePublishReason::TurnStarted
                };
                state.phase = SessionPhase::Running(Box::new(RunningTurnState::new(
                    invocation,
                    agent,
                    generation,
                    started_at_ms,
                    user_turn_durable,
                    stale_acp_retries_used,
                )));
                actions.push(KernelAction::PublishRunningPresence {
                    reason: presence_reason,
                });
                actions.push(KernelAction::StartAgentPrompt {
                    turn_id,
                    prompt_text,
                    generation,
                });
            }
            other => state.phase = other,
        },
        KernelEvent::AgentPrepareFailed { generation, code } => {
            match take_phase(&mut state.phase) {
                SessionPhase::Preparing {
                    invocation,
                    generation: expected_gen,
                    prior_warm_agent,
                    ..
                } if expected_gen == generation => {
                    state.native_activity = NativeSessionActivity::Unsupported;
                    if let Some(old) = prior_warm_agent {
                        actions.push(KernelAction::DetachAgentBackgroundCleanup {
                            agent_instance_id: old.agent_instance_id,
                        });
                    }
                    state.inbox.settle_and_retire(&invocation.turn_id);
                    let reason = TurnTerminalReason::AgentFailed { code };
                    actions.push(KernelAction::FinalizeTurn {
                        turn_id: invocation.turn_id,
                        reason,
                        outcome: TurnOutcome::Failed,
                    });
                    actions.push(KernelAction::ClearRunningPresence);
                    maybe_dispatch_when_idle(state, &mut actions);
                }
                other => state.phase = other,
            }
        }
        KernelEvent::AgentDisconnectedBeforeEvents { generation } => {
            match take_phase(&mut state.phase) {
                SessionPhase::Running(running) if running.generation == generation => {
                    if running.can_retry_stale_acp_before_events(state.workspace_encrypted) {
                        let RunningTurnState {
                            invocation,
                            agent,
                            started_at_ms,
                            user_turn_durable,
                            stale_acp_retries_used,
                            steer_flight,
                            ..
                        } = *running;
                        retire_in_flight_steer(state, steer_flight);
                        state.native_activity = NativeSessionActivity::Unsupported;
                        actions.push(KernelAction::DetachAgentBackgroundCleanup {
                            agent_instance_id: agent.agent_instance_id,
                        });
                        let next_gen = state.allocate_generation();
                        let turn_id = invocation.turn_id.clone();
                        let adapter_id = invocation.adapter_id.clone();
                        let mcp_selection_digest = invocation.mcp_selection_digest.clone();
                        state.phase = SessionPhase::Preparing {
                            invocation,
                            generation: next_gen,
                            started_at_ms,
                            user_turn_durable,
                            stale_acp_retries_used: stale_acp_retries_used + 1,
                            prior_warm_agent: None,
                        };
                        actions.push(KernelAction::PrepareNewAgent {
                            turn_id,
                            adapter_id,
                            mcp_selection_digest,
                            generation: next_gen,
                        });
                    } else {
                        let (reason, outcome, early_persisted) = if running.cancelling {
                            (TurnTerminalReason::Canceled, TurnOutcome::Canceled, true)
                        } else {
                            (
                                TurnTerminalReason::AgentFailed {
                                    code: "agent_disconnected".to_string(),
                                },
                                TurnOutcome::Failed,
                                false,
                            )
                        };
                        finish_running(
                            state,
                            *running,
                            FinishRunningDisposition {
                                detach_agent: true,
                                reason,
                                outcome,
                                early_persisted,
                                flush_outputs: false,
                            },
                            &mut actions,
                        );
                    }
                }
                other => state.phase = other,
            }
        }
        KernelEvent::AgentOutputChunk {
            generation,
            text,
            observed_at_ms,
        } => {
            state.last_observed_clock_ms = state.last_observed_clock_ms.max(observed_at_ms);
            let visible = is_visible_text(&text);
            match &mut state.phase {
                SessionPhase::Running(running) if running.generation == generation => {
                    running.any_events_observed = true;
                    running.last_output_at_ms = observed_at_ms;
                    state.last_output_at_ms = Some(observed_at_ms);
                    if visible {
                        running.produced_visible_output = true;
                    }
                    if running.user_turn_durable {
                        actions.push(KernelAction::AppendAssistantOutput {
                            turn_id: running.invocation.turn_id.clone(),
                            text,
                        });
                    } else {
                        running
                            .buffered_outputs
                            .push(BufferedTurnOutput::TextChunk { text });
                    }
                }
                SessionPhase::Idle {
                    retained_turn: Some(retained),
                    warm_agent,
                } if retained.generation == generation => {
                    state.last_output_at_ms = Some(observed_at_ms);
                    let turn_id = retained.invocation.turn_id.clone();
                    if visible
                        && warm_agent.is_some()
                        && state.native_activity == NativeSessionActivity::Unsupported
                    {
                        retained.late_activity_until_ms = Some(
                            state
                                .last_observed_clock_ms
                                .saturating_add(LATE_STREAM_ACTIVITY_TTL_MS),
                        );
                        actions.push(KernelAction::PublishRunningPresence {
                            reason: PresencePublishReason::LateStreamActivity,
                        });
                    }
                    actions.push(KernelAction::AppendAssistantOutput { turn_id, text });
                }
                _ => {}
            }
        }
        KernelEvent::AgentThoughtChunk {
            generation,
            text,
            observed_at_ms,
        } => {
            state.last_observed_clock_ms = state.last_observed_clock_ms.max(observed_at_ms);
            let visible = is_visible_text(&text);
            match &mut state.phase {
                SessionPhase::Running(running) if running.generation == generation => {
                    running.any_events_observed = true;
                    running.last_output_at_ms = observed_at_ms;
                    state.last_output_at_ms = Some(observed_at_ms);
                    if visible {
                        running.produced_visible_output = true;
                    }
                    if running.user_turn_durable {
                        actions.push(KernelAction::AppendAssistantThought {
                            turn_id: running.invocation.turn_id.clone(),
                            text,
                        });
                    } else {
                        running
                            .buffered_outputs
                            .push(BufferedTurnOutput::ThoughtChunk { text });
                    }
                }
                SessionPhase::Idle {
                    retained_turn: Some(retained),
                    warm_agent,
                } if retained.generation == generation => {
                    state.last_output_at_ms = Some(observed_at_ms);
                    let turn_id = retained.invocation.turn_id.clone();
                    if visible
                        && warm_agent.is_some()
                        && state.native_activity == NativeSessionActivity::Unsupported
                    {
                        retained.late_activity_until_ms = Some(
                            state
                                .last_observed_clock_ms
                                .saturating_add(LATE_STREAM_ACTIVITY_TTL_MS),
                        );
                        actions.push(KernelAction::PublishRunningPresence {
                            reason: PresencePublishReason::LateStreamActivity,
                        });
                    }
                    actions.push(KernelAction::AppendAssistantThought { turn_id, text });
                }
                _ => {}
            }
        }
        KernelEvent::AgentNonTextOutput {
            generation,
            observed_at_ms,
        } => {
            state.last_observed_clock_ms = state.last_observed_clock_ms.max(observed_at_ms);
            if let SessionPhase::Running(running) = &mut state.phase
                && running.generation == generation
            {
                running.any_events_observed = true;
                running.last_output_at_ms = observed_at_ms;
                state.last_output_at_ms = Some(observed_at_ms);
                if is_visible_acp_update(&AcpOutputObservation::MessageNonText) {
                    running.produced_visible_output = true;
                }
            }
        }
        KernelEvent::AgentNativeActivityUpdated {
            generation,
            activity,
        } => {
            if warm_generation_matches(&state.phase, generation) {
                state.native_activity = activity;
                if let SessionPhase::Idle {
                    retained_turn,
                    warm_agent,
                } = &mut state.phase
                {
                    let retained_turn_id = retained_turn
                        .as_ref()
                        .map(|r| r.invocation.turn_id.clone())
                        .unwrap_or_default();
                    match activity {
                        NativeSessionActivity::Running | NativeSessionActivity::Background => {
                            if let Some(r) = retained_turn {
                                r.late_activity_until_ms = None;
                            }
                            actions.push(KernelAction::PublishRunningPresence {
                                reason: PresencePublishReason::NativeWorkRunning,
                            });
                        }
                        NativeSessionActivity::RequiresAction => {
                            if let Some(r) = retained_turn {
                                r.late_activity_until_ms = None;
                            }
                            actions.push(KernelAction::PublishRunningPresence {
                                reason: PresencePublishReason::WaitingPermission,
                            });
                        }
                        NativeSessionActivity::Idle => {
                            if let Some(r) = retained_turn {
                                r.late_activity_until_ms = None;
                            }
                            if !retained_turn_id.is_empty() {
                                actions.push(KernelAction::CompleteNativeBackgroundWork {
                                    turn_id: retained_turn_id,
                                    interrupted: false,
                                });
                            }
                            if warm_agent.as_ref().is_some_and(|a| {
                                a.reuse_policy
                                    == crate::types::WarmAgentReusePolicy::RetireAfterTurn
                            }) {
                                state.native_activity = NativeSessionActivity::Unsupported;
                                if let Some(a) = warm_agent.take() {
                                    actions.push(KernelAction::RetireAgent {
                                        agent_instance_id: a.agent_instance_id,
                                    });
                                }
                            }
                            actions.push(KernelAction::ClearRunningPresence);
                            maybe_dispatch_when_idle(state, &mut actions);
                        }
                        NativeSessionActivity::Unsupported => {}
                    }
                }
            }
        }
        KernelEvent::NativeWorkProcessExited { generation, .. } => {
            if warm_generation_matches(&state.phase, generation)
                && let SessionPhase::Idle {
                    retained_turn,
                    warm_agent,
                } = &mut state.phase
            {
                let was_running_native = matches!(
                    state.native_activity,
                    NativeSessionActivity::Running
                        | NativeSessionActivity::RequiresAction
                        | NativeSessionActivity::Background
                );
                state.native_activity = NativeSessionActivity::Unsupported;
                *warm_agent = None;
                let turn_id = retained_turn
                    .as_ref()
                    .map(|r| r.invocation.turn_id.clone())
                    .unwrap_or_default();
                if let Some(r) = retained_turn {
                    r.late_activity_until_ms = None;
                }
                if was_running_native && !turn_id.is_empty() {
                    actions.push(KernelAction::CompleteNativeBackgroundWork {
                        turn_id,
                        interrupted: true,
                    });
                }
                actions.push(KernelAction::ClearRunningPresence);
                maybe_dispatch_when_idle(state, &mut actions);
            }
        }
        KernelEvent::AgentAvailableCommandsUpdated {
            generation,
            commands,
        } => {
            if warm_generation_matches(&state.phase, generation) {
                actions.push(KernelAction::PersistSessionRuntimeConfig {
                    available_commands: Some(commands),
                    config_options: None,
                });
            }
        }
        KernelEvent::AgentConfigOptionsUpdated {
            generation,
            config_options,
        } => {
            if warm_generation_matches(&state.phase, generation) {
                actions.push(KernelAction::PersistSessionRuntimeConfig {
                    available_commands: None,
                    config_options: Some(config_options),
                });
            }
        }
        KernelEvent::AdvanceClock { now_ms } => {
            state.last_observed_clock_ms = state.last_observed_clock_ms.max(now_ms);

            if let SessionPhase::Running(running) = &mut state.phase {
                let expired_ids: Vec<String> = running
                    .pending_permissions
                    .iter()
                    .filter(|(_, req)| req.deadline_ms.is_some_and(|dl| now_ms >= dl))
                    .map(|(id, _)| id.clone())
                    .collect();
                if !expired_ids.is_empty() {
                    let turn_id = running.invocation.turn_id.clone();
                    let generation = running.generation;
                    for req_id in expired_ids {
                        running.pending_permissions.remove(&req_id);
                        actions.push(KernelAction::CancelPendingPermission {
                            turn_id: turn_id.clone(),
                            request_id: req_id,
                            generation,
                        });
                    }
                    if running.pending_permissions.is_empty() && !running.cancelling {
                        running.current_action = Some("running".to_string());
                        actions.push(KernelAction::PublishRunningPresence {
                            reason: PresencePublishReason::TurnStarted,
                        });
                    }
                }
            }

            let mut expired_late = false;
            if let SessionPhase::Idle {
                retained_turn: Some(retained),
                ..
            } = &mut state.phase
                && let Some(until) = retained.late_activity_until_ms
                && state.last_observed_clock_ms >= until
            {
                retained.late_activity_until_ms = None;
                expired_late = true;
            }
            if expired_late {
                if !state.has_live_out_of_turn_work(state.last_observed_clock_ms) {
                    actions.push(KernelAction::ClearRunningPresence);
                }
                maybe_dispatch_when_idle(state, &mut actions);
            }
        }
        KernelEvent::AgentToolStatus {
            generation,
            tool_call_id,
            title,
            status,
        } => {
            if let SessionPhase::Running(running) = &mut state.phase
                && running.generation == generation
            {
                running.any_events_observed = true;
                if is_visible_acp_update(&AcpOutputObservation::ToolCall {
                    tool_call_id: tool_call_id.clone(),
                }) {
                    running.produced_visible_output = true;
                }
                if !title.trim().is_empty() && running.pending_permissions.is_empty() {
                    running.current_action = Some(title.clone());
                }
                if running.user_turn_durable {
                    actions.push(KernelAction::RecordToolStatus {
                        turn_id: running.invocation.turn_id.clone(),
                        tool_call_id,
                        title,
                        status,
                    });
                } else {
                    running
                        .buffered_outputs
                        .push(BufferedTurnOutput::ToolStatus {
                            tool_call_id,
                            title,
                            status,
                        });
                }
            }
        }
        KernelEvent::AgentToolCallDetail {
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
            observed_at_ms,
        } => {
            state.last_observed_clock_ms = state.last_observed_clock_ms.max(observed_at_ms);
            let visible = is_visible_acp_update(&AcpOutputObservation::ToolCall {
                tool_call_id: tool_call_id.clone(),
            });
            match &mut state.phase {
                SessionPhase::Running(running) if running.generation == generation => {
                    running.any_events_observed = true;
                    running.last_output_at_ms = observed_at_ms;
                    state.last_output_at_ms = Some(observed_at_ms);
                    if visible {
                        running.produced_visible_output = true;
                    }
                    if let Some(t) = title.as_deref().map(str::trim).filter(|s| !s.is_empty())
                        && running.pending_permissions.is_empty()
                    {
                        running.current_action = Some(t.to_string());
                    }
                    if running.user_turn_durable {
                        actions.push(KernelAction::RecordToolCallDetail {
                            turn_id: running.invocation.turn_id.clone(),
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
                        });
                    } else {
                        running
                            .buffered_outputs
                            .push(BufferedTurnOutput::ToolCallDetail {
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
                            });
                    }
                }
                SessionPhase::Idle {
                    retained_turn: Some(retained),
                    warm_agent,
                } if retained.generation == generation => {
                    state.last_output_at_ms = Some(observed_at_ms);
                    let turn_id = retained.invocation.turn_id.clone();
                    if visible
                        && warm_agent.is_some()
                        && state.native_activity == NativeSessionActivity::Unsupported
                    {
                        retained.late_activity_until_ms = Some(
                            state
                                .last_observed_clock_ms
                                .saturating_add(LATE_STREAM_ACTIVITY_TTL_MS),
                        );
                        actions.push(KernelAction::PublishRunningPresence {
                            reason: PresencePublishReason::LateStreamActivity,
                        });
                    }
                    actions.push(KernelAction::RecordToolCallDetail {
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
                    });
                }
                _ => {}
            }
        }
        KernelEvent::AgentPlanUpdated {
            generation,
            entries,
            observed_at_ms,
        } => {
            state.last_observed_clock_ms = state.last_observed_clock_ms.max(observed_at_ms);
            let visible = is_visible_acp_update(&AcpOutputObservation::PlanEntries {
                count: entries.len(),
            });
            match &mut state.phase {
                SessionPhase::Running(running) if running.generation == generation => {
                    running.any_events_observed = true;
                    running.last_output_at_ms = observed_at_ms;
                    state.last_output_at_ms = Some(observed_at_ms);
                    if visible {
                        running.produced_visible_output = true;
                    }
                    if running.user_turn_durable {
                        actions.push(KernelAction::RecordPlanUpdate {
                            turn_id: running.invocation.turn_id.clone(),
                            entries,
                        });
                    } else {
                        running
                            .buffered_outputs
                            .push(BufferedTurnOutput::PlanUpdate { entries });
                    }
                }
                SessionPhase::Idle {
                    retained_turn: Some(retained),
                    warm_agent,
                } if retained.generation == generation => {
                    state.last_output_at_ms = Some(observed_at_ms);
                    let turn_id = retained.invocation.turn_id.clone();
                    if visible
                        && warm_agent.is_some()
                        && state.native_activity == NativeSessionActivity::Unsupported
                    {
                        retained.late_activity_until_ms = Some(
                            state
                                .last_observed_clock_ms
                                .saturating_add(LATE_STREAM_ACTIVITY_TTL_MS),
                        );
                        actions.push(KernelAction::PublishRunningPresence {
                            reason: PresencePublishReason::LateStreamActivity,
                        });
                    }
                    actions.push(KernelAction::RecordPlanUpdate { turn_id, entries });
                }
                _ => {}
            }
        }
        KernelEvent::AgentRequestedPermission {
            generation,
            request_id,
            tool_call_id,
            requested_at_ms,
            auto_resolve_at_ms,
        } => {
            state.last_observed_clock_ms = state.last_observed_clock_ms.max(requested_at_ms);
            let timeout_ms = effective_permission_timeout_ms(
                state.permission_timeout_ms,
                auto_resolve_at_ms,
                requested_at_ms,
            );
            if let SessionPhase::Running(running) = &mut state.phase
                && running.generation == generation
            {
                running.any_events_observed = true;
                running.last_output_at_ms = requested_at_ms;
                state.last_output_at_ms = Some(requested_at_ms);
                if running.cancelling {
                    actions.push(KernelAction::CancelPendingPermission {
                        turn_id: running.invocation.turn_id.clone(),
                        request_id,
                        generation,
                    });
                    return actions;
                }
                let deadline_ms = timeout_ms.map(|ms| requested_at_ms.saturating_add(ms));
                running.pending_permissions.insert(
                    request_id.clone(),
                    PendingPermissionRequest {
                        request_id: request_id.clone(),
                        tool_call_id: tool_call_id.clone(),
                        requested_at_ms,
                        deadline_ms,
                    },
                );
                running.current_action = Some("waiting_permission".to_string());
                actions.push(KernelAction::PublishPermissionPrompt {
                    turn_id: running.invocation.turn_id.clone(),
                    request_id,
                    tool_call_id,
                    deadline_ms,
                });
                actions.push(KernelAction::PublishRunningPresence {
                    reason: PresencePublishReason::WaitingPermission,
                });
            }
        }
        KernelEvent::HoldPendingPermission { request_id } => {
            if let SessionPhase::Running(running) = &mut state.phase
                && let Some(req) = running.pending_permissions.get_mut(&request_id)
            {
                req.deadline_ms = None;
            }
        }
        KernelEvent::UserRepliedPermission {
            request_id,
            selected_option_id,
            cancelled,
        } => {
            if let SessionPhase::Running(running) = &mut state.phase
                && running.pending_permissions.remove(&request_id).is_some()
            {
                let generation = running.generation;
                actions.push(KernelAction::ForwardPermissionReply {
                    generation,
                    request_id,
                    selected_option_id,
                    cancelled,
                });
                if running.pending_permissions.is_empty() && !running.cancelling {
                    running.current_action = Some("running".to_string());
                    actions.push(KernelAction::PublishRunningPresence {
                        reason: PresencePublishReason::TurnStarted,
                    });
                }
            }
        }
        KernelEvent::RequestSteer { invocation } => {
            if let Err(reason) =
                can_accept_steer(&state.phase, &invocation, state.workspace_encrypted)
            {
                if reason == "unsigned_encrypted_input" {
                    actions.push(KernelAction::InputRejected {
                        turn_id: invocation.turn_id,
                        outcome: InboxAdmitOutcome::RejectedUnsignedEncryptedInput,
                    });
                } else {
                    actions.push(KernelAction::SteerRejected {
                        steer_turn_id: invocation.turn_id,
                        reason,
                    });
                }
                return actions;
            }
            if let SessionPhase::Running(running) = &mut state.phase {
                if invocation.mcp_selection_digest != running.invocation.mcp_selection_digest {
                    state.inbox.admit(invocation, state.workspace_encrypted);
                    return actions;
                }
                let steer_turn_id = invocation.turn_id.clone();
                let prompt_text = invocation.prompt_text.clone();
                let generation = running.generation;
                running.steer_flight = SteerFlightState::WaitingVerdict {
                    replacement: invocation,
                };
                actions.push(KernelAction::SendAgentSteer {
                    generation,
                    steer_turn_id,
                    prompt_text,
                });
            }
        }
        KernelEvent::SteerVerdictReceived {
            generation,
            outcome,
        } => {
            if let SessionPhase::Running(running) = &mut state.phase
                && running.generation == generation
                && let SteerFlightState::WaitingVerdict { replacement } =
                    std::mem::replace(&mut running.steer_flight, SteerFlightState::None)
            {
                match outcome {
                    SteerOutcome::Applied => {
                        state.inbox.settle_and_retire(&running.invocation.turn_id);
                        state
                            .inbox
                            .known_turn_ids
                            .insert(replacement.turn_id.clone());
                        running.user_turn_durable =
                            state.durable_user_turn_ids.contains(&replacement.turn_id);
                        running.any_events_observed = true;
                        running.invocation = replacement;
                    }
                    SteerOutcome::NotApplied => {
                        state.inbox.admit(replacement, state.workspace_encrypted);
                    }
                    SteerOutcome::Unknown => {
                        state.inbox.mark_uncertain_and_retire(&replacement.turn_id);
                    }
                }
            }
        }
        KernelEvent::AgentPromptAccepted { generation } => {
            if let SessionPhase::Running(running) = &mut state.phase
                && running.generation == generation
            {
                running.any_events_observed = true;
            }
        }
        KernelEvent::AgentPromptFinished { generation } => match take_phase(&mut state.phase) {
            SessionPhase::Running(running) if running.generation == generation => {
                let (reason, outcome, early_persisted) = if running.cancelling {
                    (TurnTerminalReason::Canceled, TurnOutcome::Canceled, true)
                } else if running.produced_visible_output {
                    (TurnTerminalReason::Completed, TurnOutcome::Completed, false)
                } else {
                    (
                        TurnTerminalReason::SilentNoOutput,
                        TurnOutcome::Silent,
                        false,
                    )
                };
                finish_running(
                    state,
                    *running,
                    FinishRunningDisposition {
                        detach_agent: false,
                        reason,
                        outcome,
                        early_persisted,
                        flush_outputs: true,
                    },
                    &mut actions,
                );
            }
            other => state.phase = other,
        },
        KernelEvent::AgentCrashed { generation, code } => match take_phase(&mut state.phase) {
            SessionPhase::Running(running) if running.generation == generation => {
                let (reason, outcome, early_persisted) = if running.cancelling {
                    (TurnTerminalReason::Canceled, TurnOutcome::Canceled, true)
                } else {
                    (
                        TurnTerminalReason::AgentFailed { code },
                        TurnOutcome::Failed,
                        false,
                    )
                };
                finish_running(
                    state,
                    *running,
                    FinishRunningDisposition {
                        detach_agent: true,
                        reason,
                        outcome,
                        early_persisted,
                        flush_outputs: true,
                    },
                    &mut actions,
                );
            }
            other => state.phase = other,
        },
        KernelEvent::AgentTurnFailed { generation, code } => match take_phase(&mut state.phase) {
            SessionPhase::Running(running) if running.generation == generation => {
                let (reason, outcome, early_persisted) = if running.cancelling {
                    (TurnTerminalReason::Canceled, TurnOutcome::Canceled, true)
                } else {
                    (
                        TurnTerminalReason::AgentFailed { code },
                        TurnOutcome::Failed,
                        false,
                    )
                };
                finish_running(
                    state,
                    *running,
                    FinishRunningDisposition {
                        detach_agent: false,
                        reason,
                        outcome,
                        early_persisted,
                        flush_outputs: true,
                    },
                    &mut actions,
                );
            }
            other => state.phase = other,
        },
        KernelEvent::CancelDrainTimedOut { generation } => match take_phase(&mut state.phase) {
            SessionPhase::Running(running)
                if running.generation == generation && running.cancelling =>
            {
                finish_running(
                    state,
                    *running,
                    FinishRunningDisposition {
                        detach_agent: true,
                        reason: TurnTerminalReason::Canceled,
                        outcome: TurnOutcome::Canceled,
                        early_persisted: true,
                        flush_outputs: false,
                    },
                    &mut actions,
                );
            }
            other => state.phase = other,
        },
        KernelEvent::CancelRequested {
            target_turn_id,
            pause_inbox,
            marker,
        } => {
            if let Some(m) = marker {
                let Some(normalized) = canonical_cancel_marker(&m) else {
                    return actions;
                };
                if !state.seen_cancel_markers.insert(normalized) {
                    return actions;
                }
            }
            if let Some(req_tid) = target_turn_id.as_deref()
                && !state.cancel_target_matches(req_tid)
            {
                return actions;
            }
            state.inbox.paused |= pause_inbox;
            let out_of_turn_interrupt_gen =
                state.live_out_of_turn_generation(state.last_observed_clock_ms);
            if matches!(
                state.native_activity,
                NativeSessionActivity::Running | NativeSessionActivity::Background
            ) {
                state.native_activity = NativeSessionActivity::Idle;
            }
            match take_phase(&mut state.phase) {
                SessionPhase::Idle {
                    mut retained_turn,
                    mut warm_agent,
                } => {
                    if let Some(r) = &mut retained_turn {
                        r.late_activity_until_ms = None;
                    }
                    if warm_agent.as_ref().is_some_and(|a| {
                        a.reuse_policy == crate::types::WarmAgentReusePolicy::RetireAfterTurn
                    }) {
                        state.native_activity = NativeSessionActivity::Unsupported;
                        if let Some(a) = warm_agent.take() {
                            actions.push(KernelAction::RetireAgent {
                                agent_instance_id: a.agent_instance_id,
                            });
                        }
                    } else if let Some(generation) = out_of_turn_interrupt_gen {
                        actions.push(KernelAction::InterruptAgent { generation });
                    }
                    actions.push(KernelAction::ClearRunningPresence);
                    state.phase = SessionPhase::Idle {
                        retained_turn,
                        warm_agent,
                    };
                }
                SessionPhase::Preparing {
                    invocation,
                    generation,
                    started_at_ms,
                    prior_warm_agent,
                    ..
                } => {
                    actions.push(KernelAction::InterruptAgent { generation });
                    if let Some(old) = &prior_warm_agent {
                        actions.push(KernelAction::DetachAgentBackgroundCleanup {
                            agent_instance_id: old.agent_instance_id.clone(),
                        });
                    }
                    let turn_id = invocation.turn_id.clone();
                    actions.push(KernelAction::PersistEarlyCancelOutcome {
                        turn_id: turn_id.clone(),
                        pause_inbox,
                    });
                    let ctx = build_finalization_ctx(
                        state,
                        false,
                        false,
                        false,
                        TurnOutcome::Canceled,
                        true,
                    );
                    state.phase = SessionPhase::Settling {
                        invocation,
                        agent: None,
                        generation,
                        started_at_ms,
                        reason: TurnTerminalReason::Canceled,
                        outcome: TurnOutcome::Canceled,
                        finalization_ctx: ctx.clone(),
                    };
                    actions.push(KernelAction::BeginSettling {
                        turn_id,
                        generation,
                        reason: TurnTerminalReason::Canceled,
                        outcome: TurnOutcome::Canceled,
                        finalization_ctx: ctx,
                    });
                }
                SessionPhase::Running(mut running) => {
                    if !running.cancelling {
                        running.cancelling = true;
                        running.current_action = Some("cancelling".to_string());
                        // Invariant: cancel all pending permissions BEFORE sending session/cancel.
                        cancel_all_pending_permissions(&mut running, &mut actions);
                        if let SteerFlightState::WaitingVerdict { replacement } =
                            std::mem::replace(&mut running.steer_flight, SteerFlightState::None)
                        {
                            state.inbox.mark_uncertain_and_retire(&replacement.turn_id);
                        }
                        let generation = running.generation;
                        let turn_id = running.invocation.turn_id.clone();
                        actions.push(KernelAction::InterruptAgent { generation });
                        actions.push(KernelAction::PersistEarlyCancelOutcome {
                            turn_id,
                            pause_inbox,
                        });
                    }
                    state.phase = SessionPhase::Running(running);
                }
                other => state.phase = other,
            }
        }
        KernelEvent::SettlingCompleted { generation } => match take_phase(&mut state.phase) {
            SessionPhase::Settling {
                invocation,
                agent,
                generation: expected_gen,
                reason,
                outcome,
                ..
            } if expected_gen == generation => {
                state.inbox.settle_and_retire(&invocation.turn_id);
                let turn_id = invocation.turn_id.clone();
                let retained_turn =
                    matches!(reason, TurnTerminalReason::Completed).then_some(RetainedTurn {
                        invocation,
                        generation,
                        late_activity_until_ms: None,
                    });
                let keep_for_native_work = matches!(reason, TurnTerminalReason::Completed)
                    && matches!(
                        state.native_activity,
                        NativeSessionActivity::Running
                            | NativeSessionActivity::RequiresAction
                            | NativeSessionActivity::Background
                    );
                let warm_agent = match agent {
                    Some(a)
                        if a.reuse_policy
                            == crate::types::WarmAgentReusePolicy::RetireAfterTurn
                            && !keep_for_native_work =>
                    {
                        state.native_activity = NativeSessionActivity::Unsupported;
                        actions.push(KernelAction::RetireAgent {
                            agent_instance_id: a.agent_instance_id,
                        });
                        None
                    }
                    None => {
                        state.native_activity = NativeSessionActivity::Unsupported;
                        None
                    }
                    other => other,
                };
                actions.push(KernelAction::FinalizeTurn {
                    turn_id,
                    reason,
                    outcome,
                });
                state.phase = SessionPhase::Idle {
                    retained_turn,
                    warm_agent,
                };
                if state.has_live_out_of_turn_work(state.last_observed_clock_ms) {
                    actions.push(KernelAction::PublishRunningPresence {
                        reason: PresencePublishReason::NativeWorkRunning,
                    });
                } else if matches!(state.native_activity, NativeSessionActivity::RequiresAction)
                    && matches!(
                        state.phase,
                        SessionPhase::Idle {
                            warm_agent: Some(_),
                            ..
                        }
                    )
                {
                    actions.push(KernelAction::PublishRunningPresence {
                        reason: PresencePublishReason::WaitingPermission,
                    });
                } else {
                    actions.push(KernelAction::ClearRunningPresence);
                }
                maybe_dispatch_when_idle(state, &mut actions);
            }
            other => state.phase = other,
        },
        KernelEvent::SettlingTimedOut { generation } => match take_phase(&mut state.phase) {
            SessionPhase::Settling {
                invocation,
                agent,
                generation: expected_gen,
                reason,
                outcome,
                ..
            } if expected_gen == generation => {
                state.native_activity = NativeSessionActivity::Unsupported;
                state.inbox.settle_and_retire(&invocation.turn_id);
                if let Some(a) = agent {
                    actions.push(KernelAction::DetachAgentBackgroundCleanup {
                        agent_instance_id: a.agent_instance_id,
                    });
                }
                actions.push(KernelAction::FinalizeTurn {
                    turn_id: invocation.turn_id,
                    reason,
                    outcome,
                });
                actions.push(KernelAction::ClearRunningPresence);
                maybe_dispatch_when_idle(state, &mut actions);
            }
            other => state.phase = other,
        },
        KernelEvent::RequestChildSessionCreate { child_session_id } => {
            if state.inbox.paused {
                actions.push(KernelAction::ChildSessionRejected {
                    child_session_id,
                    reason: ChildRejectReason::CollaborationStopped,
                });
            } else {
                match state.child_delegation.try_admit_child(&child_session_id) {
                    Ok(child_depth) => {
                        actions.push(KernelAction::ChildSessionAdmitted {
                            child_session_id,
                            child_depth,
                        });
                    }
                    Err(reason) => {
                        actions.push(KernelAction::ChildSessionRejected {
                            child_session_id,
                            reason,
                        });
                    }
                }
            }
        }
        KernelEvent::ArchiveRequested => {
            state.inbox.paused = true;
            state.native_activity = NativeSessionActivity::Unsupported;
            match take_phase(&mut state.phase) {
                SessionPhase::Idle {
                    warm_agent: Some(w),
                    ..
                } => {
                    actions.push(KernelAction::RetireAgent {
                        agent_instance_id: w.agent_instance_id,
                    });
                }
                SessionPhase::Preparing {
                    invocation,
                    generation,
                    prior_warm_agent,
                    ..
                } => {
                    actions.push(KernelAction::InterruptAgent { generation });
                    if let Some(old) = prior_warm_agent {
                        actions.push(KernelAction::RetireAgent {
                            agent_instance_id: old.agent_instance_id,
                        });
                    }
                    state.inbox.settle_and_retire(&invocation.turn_id);
                }
                SessionPhase::Running(mut running) => {
                    cancel_all_pending_permissions(&mut running, &mut actions);
                    let steer_flight =
                        std::mem::replace(&mut running.steer_flight, SteerFlightState::None);
                    retire_in_flight_steer(state, steer_flight);
                    actions.push(KernelAction::InterruptAgent {
                        generation: running.generation,
                    });
                    actions.push(KernelAction::RetireAgent {
                        agent_instance_id: running.agent.agent_instance_id,
                    });
                    state.inbox.settle_and_retire(&running.invocation.turn_id);
                    actions.push(KernelAction::PersistEarlyCancelOutcome {
                        turn_id: running.invocation.turn_id,
                        pause_inbox: true,
                    });
                }
                SessionPhase::Settling {
                    invocation,
                    agent: Some(a),
                    ..
                } => {
                    actions.push(KernelAction::RetireAgent {
                        agent_instance_id: a.agent_instance_id,
                    });
                    state.inbox.settle_and_retire(&invocation.turn_id);
                }
                _ => {}
            }
            state.phase = SessionPhase::Archived;
            actions.push(KernelAction::ClearRunningPresence);
        }
        KernelEvent::ShutdownRequested => {
            state.native_activity = NativeSessionActivity::Unsupported;
            match take_phase(&mut state.phase) {
                SessionPhase::Idle {
                    warm_agent: Some(w),
                    ..
                } => {
                    actions.push(KernelAction::RetireAgent {
                        agent_instance_id: w.agent_instance_id,
                    });
                }
                SessionPhase::Preparing {
                    generation,
                    prior_warm_agent,
                    ..
                } => {
                    actions.push(KernelAction::InterruptAgent { generation });
                    if let Some(old) = prior_warm_agent {
                        actions.push(KernelAction::RetireAgent {
                            agent_instance_id: old.agent_instance_id,
                        });
                    }
                }
                SessionPhase::Running(mut running) => {
                    cancel_all_pending_permissions(&mut running, &mut actions);
                    let steer_flight =
                        std::mem::replace(&mut running.steer_flight, SteerFlightState::None);
                    retire_in_flight_steer(state, steer_flight);
                    actions.push(KernelAction::InterruptAgent {
                        generation: running.generation,
                    });
                    actions.push(KernelAction::RetireAgent {
                        agent_instance_id: running.agent.agent_instance_id,
                    });
                }
                SessionPhase::Settling { agent: Some(a), .. } => {
                    actions.push(KernelAction::RetireAgent {
                        agent_instance_id: a.agent_instance_id,
                    });
                }
                _ => {}
            }
            state.phase = SessionPhase::Idle {
                retained_turn: None,
                warm_agent: None,
            };
        }
        KernelEvent::RecoverAfterCrash => {
            state.native_activity = NativeSessionActivity::Unsupported;
            let retired_ids = state.inbox.recover_after_crash();
            for turn_id in retired_ids {
                actions.push(KernelAction::FinalizeTurn {
                    turn_id,
                    reason: TurnTerminalReason::StartupInterruptedUnknown,
                    outcome: TurnOutcome::Interrupted,
                });
            }
            actions.push(KernelAction::ClearRunningPresence);
            state.phase = SessionPhase::Idle {
                retained_turn: None,
                warm_agent: None,
            };
            maybe_dispatch_when_idle(state, &mut actions);
        }
    }

    actions
}
