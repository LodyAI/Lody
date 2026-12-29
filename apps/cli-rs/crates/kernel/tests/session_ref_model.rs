#![forbid(unsafe_code)]

use lody_kernel::{
    FinalizationContext, FinalizationStage, FrozenTurnInvocation, Generation, InboxAdmitOutcome,
    KernelAction, KernelEvent, NativeSessionActivity, SessionPhase, SessionState, SteerOutcome,
    TurnOutcome, TurnSourceKind, WarmAgentHandle, effective_permission_timeout_ms,
    plan_finalization, step,
};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

/// Deterministic SplitMix64 PRNG (zero external crates).
struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn gen_range(&mut self, upper: usize) -> usize {
        if upper == 0 {
            return 0;
        }
        (self.next_u64() as usize) % upper
    }

    fn gen_bool(&mut self) -> bool {
        (self.next_u64() & 1) == 1
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpKind {
    SubmitTurn,
    Steer,
    Cancel,
    PermissionRequested,
    PermissionReplied,
    AdvanceClock,
    AgentEventVisible,
    AgentEventWhitespace,
    AgentEventToolCall,
    AgentNativeActivity,
    TurnFinished,
    CrashRecovery,
    Archive,
}

impl OpKind {
    const ALL: [Self; 13] = [
        Self::SubmitTurn,
        Self::Steer,
        Self::Cancel,
        Self::PermissionRequested,
        Self::PermissionReplied,
        Self::AdvanceClock,
        Self::AgentEventVisible,
        Self::AgentEventWhitespace,
        Self::AgentEventToolCall,
        Self::AgentNativeActivity,
        Self::TurnFinished,
        Self::CrashRecovery,
        Self::Archive,
    ];
}

#[derive(Debug, Default)]
struct ReferenceModel {
    archived: bool,
    now_ms: u64,
    active_generation: Option<Generation>,
    active_turn_id: Option<String>,
    pending_permissions: BTreeMap<String, Option<u64>>,
    retired_turns: BTreeSet<String>,
    known_turns: BTreeSet<String>,
    cancelling: bool,
    paused: bool,
    perm_seq: u64,
    turn_seq: u64,
    agent_seq: u64,
    cancel_seq: u64,
}

impl ReferenceModel {
    fn sync_from_post_step(&mut self, state: &SessionState) {
        self.now_ms = state.last_observed_clock_ms;
        self.paused = state.inbox.paused;
        self.archived = state.is_archived();
        self.retired_turns = state.inbox.retired_turn_ids.clone();
        self.known_turns = state.inbox.known_turn_ids.clone();

        match &state.phase {
            SessionPhase::Idle { .. } | SessionPhase::Archived => {
                self.active_generation = None;
                self.active_turn_id = None;
                self.pending_permissions.clear();
                self.cancelling = false;
            }
            SessionPhase::Preparing {
                invocation,
                generation,
                ..
            } => {
                self.active_generation = Some(*generation);
                self.active_turn_id = Some(invocation.turn_id.clone());
                self.pending_permissions.clear();
                self.cancelling = false;
            }
            SessionPhase::Running(r) => {
                self.active_generation = Some(r.generation);
                self.active_turn_id = Some(r.invocation.turn_id.clone());
                self.pending_permissions = r
                    .pending_permissions
                    .iter()
                    .map(|(k, v)| (k.clone(), v.deadline_ms))
                    .collect();
                self.cancelling = r.cancelling;
            }
            SessionPhase::Settling {
                invocation,
                generation,
                outcome,
                ..
            } => {
                self.active_generation = Some(*generation);
                self.active_turn_id = Some(invocation.turn_id.clone());
                self.pending_permissions.clear();
                self.cancelling = matches!(outcome, TurnOutcome::Canceled);
            }
        }
    }
}

fn assert_finalization_three_invariants(outcome: TurnOutcome, ctx: FinalizationContext) {
    let stages = plan_finalization(outcome, ctx);
    let pos = |target: FinalizationStage| stages.iter().position(|s| *s == target);

    if let (Some(persist_idx), Some(end_idx)) = (
        pos(FinalizationStage::PersistCancelOutcome),
        pos(FinalizationStage::EndAcpState),
    ) {
        assert!(
            persist_idx < end_idx,
            "invariant 1 violated: PersistCancelOutcome ({persist_idx}) must precede EndAcpState ({end_idx}) in {stages:?}"
        );
    }

    if let (Some(eval_idx), Some(end_idx)) = (
        pos(FinalizationStage::EvaluateVisibleOutput),
        pos(FinalizationStage::EndAcpState),
    ) {
        assert!(
            eval_idx < end_idx,
            "invariant 2 violated: EvaluateVisibleOutput ({eval_idx}) must precede EndAcpState ({end_idx}) in {stages:?}"
        );
    }

    if let (Some(rel_idx), Some(pub_idx)) = (
        pos(FinalizationStage::ReleaseTurnSlot),
        pos(FinalizationStage::PublishCompletionNotification),
    ) {
        assert!(
            rel_idx < pub_idx,
            "invariant 3 violated: ReleaseTurnSlot ({rel_idx}) must precede PublishCompletionNotification ({pub_idx}) in {stages:?}"
        );
    }

    if let (Some(rel_idx), Some(await_idx)) = (
        pos(FinalizationStage::ReleaseTurnSlot),
        pos(FinalizationStage::AwaitNativeWorkSettlement),
    ) {
        assert!(
            rel_idx < await_idx,
            "invariant 3b violated: ReleaseTurnSlot ({rel_idx}) must precede AwaitNativeWorkSettlement ({await_idx}) in {stages:?}"
        );
    }
}

fn make_invocation(
    turn_id: String,
    source: TurnSourceKind,
    signed_intent_verified: bool,
    mcp_digest: &str,
) -> FrozenTurnInvocation {
    FrozenTurnInvocation {
        turn_id,
        requester_user_id: "u_sim".to_string(),
        prompt_text: "run task".to_string(),
        source,
        adapter_id: "codex".to_string(),
        mcp_selection_digest: mcp_digest.to_string(),
        signed_intent_verified,
        from_inbox: !source.is_human_priority(),
    }
}

fn make_agent(id: String) -> WarmAgentHandle {
    WarmAgentHandle {
        agent_instance_id: id,
        adapter_id: "codex".to_string(),
        mcp_selection_digest: "mcp_v1".to_string(),
        owner_user_id: "u_sim".to_string(),
        advertises_session_activity: false,
        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
    }
}

fn assert_step_invariants(
    prev_model: &ReferenceModel,
    prev_state: &SessionState,
    event: &KernelEvent,
    next_state: &SessionState,
    actions: &[KernelAction],
) {
    // Invariant A: At most 1 active turn at any point in time.
    let active_turns = match &next_state.phase {
        SessionPhase::Idle { .. } | SessionPhase::Archived => 0usize,
        SessionPhase::Preparing { .. }
        | SessionPhase::Running(_)
        | SessionPhase::Settling { .. } => 1usize,
    };
    assert!(active_turns <= 1, "at most 1 active turn invariant");

    let crossed_fence_count = next_state
        .inbox
        .entries
        .iter()
        .filter(|e| e.fence.crossed_transport_fence())
        .count();
    assert!(
        crossed_fence_count <= 1,
        "at most 1 inbox entry may cross transport fence simultaneously, found {crossed_fence_count}"
    );
    if matches!(
        next_state.phase,
        SessionPhase::Idle { .. } | SessionPhase::Archived
    ) {
        assert_eq!(
            crossed_fence_count, 0,
            "idle or archived phase must have 0 in-flight inbox entries"
        );
    }

    let start_prompt_count = actions
        .iter()
        .filter(|a| matches!(a, KernelAction::StartAgentPrompt { .. }))
        .count();
    let prepare_count = actions
        .iter()
        .filter(|a| {
            matches!(
                a,
                KernelAction::PrepareNewAgent { .. } | KernelAction::ReuseWarmAgent { .. }
            )
        })
        .count();
    assert!(start_prompt_count <= 1);
    assert!(prepare_count <= 1);

    // Invariant B: Once Archived, never accepts new turns or resumes execution.
    if prev_model.archived {
        assert!(
            matches!(next_state.phase, SessionPhase::Archived),
            "Archived session must never transition out of Archived"
        );
        for action in actions {
            assert!(
                !matches!(
                    action,
                    KernelAction::PrepareNewAgent { .. }
                        | KernelAction::ReuseWarmAgent { .. }
                        | KernelAction::StartAgentPrompt { .. }
                        | KernelAction::ChildSessionAdmitted { .. }
                        | KernelAction::BeginSettling { .. }
                ),
                "Archived session emitted forbidden execution action: {action:?}"
            );
        }
        if let KernelEvent::SubmitInput { invocation } = event {
            assert!(
                actions.iter().any(|a| matches!(
                    a,
                    KernelAction::InputRejected {
                        turn_id,
                        outcome: InboxAdmitOutcome::RejectedRetiredId
                    } if turn_id == &invocation.turn_id
                )),
                "Archived session must reject SubmitInput with RejectedRetiredId"
            );
        }
        if let KernelEvent::RequestSteer { invocation } = event {
            assert!(
                actions.iter().any(|a| matches!(
                    a,
                    KernelAction::SteerRejected {
                        steer_turn_id,
                        reason: "session_archived"
                    } if steer_turn_id == &invocation.turn_id
                )),
                "Archived session must reject RequestSteer with session_archived"
            );
        }
    }

    // Retired turn IDs can never be re-admitted or executed.
    if !prev_model.archived
        && let KernelEvent::SubmitInput { invocation } = event
        && prev_model.retired_turns.contains(&invocation.turn_id)
        && (!prev_state.workspace_encrypted || invocation.signed_intent_verified)
    {
        assert!(
            actions.iter().any(|a| matches!(
                a,
                KernelAction::InputRejected {
                    turn_id,
                    outcome: InboxAdmitOutcome::RejectedRetiredId
                } if turn_id == &invocation.turn_id
            )),
            "retired turn {} must be rejected with RejectedRetiredId",
            invocation.turn_id
        );
    }

    if let SessionPhase::Idle {
        warm_agent: Some(a),
        ..
    } = &next_state.phase
        && a.reuse_policy == lody_kernel::WarmAgentReusePolicy::RetireAfterTurn
    {
        assert!(
            matches!(
                next_state.native_activity,
                NativeSessionActivity::Running
                    | NativeSessionActivity::RequiresAction
                    | NativeSessionActivity::Background
            ),
            "Idle.warm_agent may only retain a RetireAfterTurn agent while native activity is active, got {:?}",
            next_state.native_activity
        );
    }
    if actions
        .iter()
        .any(|a| matches!(a, KernelAction::ReuseWarmAgent { .. }))
        && let SessionPhase::Preparing {
            prior_warm_agent: Some(prior),
            ..
        } = &prev_state.phase
    {
        assert_eq!(
            prior.reuse_policy,
            lody_kernel::WarmAgentReusePolicy::Reusable,
            "ReuseWarmAgent must never target a RetireAfterTurn agent"
        );
    }

    // Invariant C: Any Cancel / Archive / Shutdown cancels all pending permissions BEFORE interrupting agent.
    if matches!(
        event,
        KernelEvent::CancelRequested { .. }
            | KernelEvent::ArchiveRequested
            | KernelEvent::ShutdownRequested
    ) && !prev_model.archived
    {
        if !prev_model.pending_permissions.is_empty() && !prev_model.cancelling {
            for req_id in prev_model.pending_permissions.keys() {
                assert!(
                    actions.iter().any(|a| matches!(
                        a,
                        KernelAction::CancelPendingPermission { request_id, .. } if request_id == req_id
                    )),
                    "cancel/archive/shutdown must emit CancelPendingPermission for {req_id}"
                );
            }
            let max_cancel_perm_idx = actions
                .iter()
                .enumerate()
                .filter(|(_, a)| matches!(a, KernelAction::CancelPendingPermission { .. }))
                .map(|(idx, _)| idx)
                .max()
                .expect("at least one CancelPendingPermission");
            if let Some(min_interrupt_idx) = actions
                .iter()
                .enumerate()
                .filter(|(_, a)| matches!(a, KernelAction::InterruptAgent { .. }))
                .map(|(idx, _)| idx)
                .min()
            {
                assert!(
                    max_cancel_perm_idx < min_interrupt_idx,
                    "CancelPendingPermission ({max_cancel_perm_idx}) MUST strictly precede InterruptAgent ({min_interrupt_idx})"
                );
            }
        }
        if let SessionPhase::Running(r) = &next_state.phase {
            assert!(
                r.pending_permissions.is_empty(),
                "pending_permissions must be drained after CancelRequested"
            );
        }
    }

    // Invariant D: Permission timeout matches effective_permission_timeout_ms and auto-releases on expiry.
    if !prev_model.archived
        && let KernelEvent::AgentRequestedPermission {
            generation,
            request_id,
            requested_at_ms,
            auto_resolve_at_ms,
            ..
        } = event
        && let SessionPhase::Running(prev_r) = &prev_state.phase
        && prev_r.generation == *generation
        && !prev_r.cancelling
    {
        let expected_timeout = effective_permission_timeout_ms(
            prev_state.permission_timeout_ms,
            *auto_resolve_at_ms,
            *requested_at_ms,
        );
        let expected_deadline = expected_timeout.map(|ms| requested_at_ms.saturating_add(ms));
        let SessionPhase::Running(next_r) = &next_state.phase else {
            panic!("Running state must stay Running after permission request");
        };
        let stored = next_r
            .pending_permissions
            .get(request_id)
            .expect("permission must be stored");
        assert_eq!(stored.deadline_ms, expected_deadline);
        assert!(actions.iter().any(|a| matches!(
            a,
            KernelAction::PublishPermissionPrompt {
                request_id: rid,
                deadline_ms,
                ..
            } if rid == request_id && *deadline_ms == expected_deadline
        )));
    }

    if !prev_model.archived
        && let KernelEvent::AdvanceClock { now_ms } = event
        && matches!(prev_state.phase, SessionPhase::Running(_))
    {
        let expired: Vec<String> = prev_model
            .pending_permissions
            .iter()
            .filter(|&(_, deadline)| deadline.is_some_and(|dl| *now_ms >= dl))
            .map(|(id, _)| id.clone())
            .collect();
        for req_id in &expired {
            assert!(
                actions.iter().any(|a| matches!(
                    a,
                    KernelAction::CancelPendingPermission { request_id, .. } if request_id == req_id
                )),
                "expired permission {req_id} must auto-release at now_ms={now_ms}"
            );
            assert!(
                !next_state.has_pending_permission(req_id),
                "expired permission {req_id} must be removed from state"
            );
        }
    }

    // Invariant E: Every BeginSettling FinalizationContext satisfies plan_finalization's 3 ordering invariants.
    for action in actions {
        if let KernelAction::BeginSettling {
            outcome,
            finalization_ctx,
            ..
        } = action
        {
            assert_finalization_three_invariants(*outcome, finalization_ctx.clone());
        }
    }
}

#[test]
fn reference_model_50_seeds_x_200_steps_satisfies_all_invariants() {
    let mut covered_ops = BTreeSet::new();

    for seed_idx in 0..50u64 {
        let seed =
            0xD3B0_5EED_0000_0001u64.wrapping_add(seed_idx.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut rng = SplitMix64::new(seed);
        let workspace_encrypted = seed_idx % 3 == 0;
        let mut state = SessionState::new(format!("sess_{seed_idx}"), workspace_encrypted, 0);
        state.permission_timeout_ms = Some(1_000 + (rng.gen_range(5) as u64) * 500);
        let mut model = ReferenceModel::default();

        for step_idx in 0..200usize {
            // Bias slightly toward finishing Preparing/Settling transitions so the session
            // explores deep multi-turn cycles across all 200 steps.
            let event = if step_idx == 185 && !model.archived && rng.gen_bool() {
                covered_ops.insert("Archive");
                KernelEvent::ArchiveRequested
            } else if matches!(state.phase, SessionPhase::Preparing { .. }) && rng.gen_range(3) < 2
            {
                let SessionPhase::Preparing { generation, .. } = state.phase else {
                    unreachable!()
                };
                if rng.gen_range(6) == 0 {
                    covered_ops.insert("TurnFinished");
                    KernelEvent::AgentPrepareFailed {
                        generation,
                        code: "spawn_failed".to_string(),
                    }
                } else {
                    covered_ops.insert("SubmitTurn");
                    model.agent_seq += 1;
                    let mut agent = make_agent(format!("agent_{}", model.agent_seq));
                    if rng.gen_range(4) == 0 {
                        agent.reuse_policy = lody_kernel::WarmAgentReusePolicy::RetireAfterTurn;
                    }
                    KernelEvent::AgentPrepared { generation, agent }
                }
            } else if matches!(state.phase, SessionPhase::Settling { .. }) && rng.gen_range(3) < 2 {
                let SessionPhase::Settling { generation, .. } = state.phase else {
                    unreachable!()
                };
                covered_ops.insert("TurnFinished");
                if rng.gen_bool() {
                    KernelEvent::SettlingCompleted { generation }
                } else {
                    KernelEvent::SettlingTimedOut { generation }
                }
            } else {
                let op = OpKind::ALL[rng.gen_range(OpKind::ALL.len())];
                match op {
                    OpKind::SubmitTurn => {
                        covered_ops.insert("SubmitTurn");
                        let source = match rng.gen_range(4) {
                            0 => TurnSourceKind::Human,
                            1 => TurnSourceKind::AgentDelegationChat,
                            2 => TurnSourceKind::Schedule,
                            _ => TurnSourceKind::HostAutomation,
                        };
                        let turn_id = if !model.retired_turns.is_empty() && rng.gen_range(6) == 0 {
                            let idx = rng.gen_range(model.retired_turns.len());
                            model
                                .retired_turns
                                .iter()
                                .nth(idx)
                                .cloned()
                                .unwrap_or_else(|| "t_ret".to_string())
                        } else if !model.known_turns.is_empty() && rng.gen_range(8) == 0 {
                            let idx = rng.gen_range(model.known_turns.len());
                            model
                                .known_turns
                                .iter()
                                .nth(idx)
                                .cloned()
                                .unwrap_or_else(|| "t_dup".to_string())
                        } else {
                            model.turn_seq += 1;
                            format!("t_{seed_idx}_{}", model.turn_seq)
                        };
                        let signed = !workspace_encrypted || rng.gen_range(5) != 0;
                        let digest = if rng.gen_range(5) == 0 {
                            "mcp_v2"
                        } else {
                            "mcp_v1"
                        };
                        KernelEvent::SubmitInput {
                            invocation: make_invocation(turn_id, source, signed, digest),
                        }
                    }
                    OpKind::Steer => {
                        covered_ops.insert("Steer");
                        if let SessionPhase::Running(r) = &state.phase
                            && !matches!(r.steer_flight, lody_kernel::SteerFlightState::None)
                            && rng.gen_bool()
                        {
                            let outcome = match rng.gen_range(3) {
                                0 => SteerOutcome::Applied,
                                1 => SteerOutcome::NotApplied,
                                _ => SteerOutcome::Unknown,
                            };
                            KernelEvent::SteerVerdictReceived {
                                generation: r.generation,
                                outcome,
                            }
                        } else {
                            model.turn_seq += 1;
                            let signed = !workspace_encrypted || rng.gen_bool();
                            KernelEvent::RequestSteer {
                                invocation: make_invocation(
                                    format!("steer_{seed_idx}_{}", model.turn_seq),
                                    TurnSourceKind::Human,
                                    signed,
                                    "mcp_v1",
                                ),
                            }
                        }
                    }
                    OpKind::Cancel => {
                        covered_ops.insert("Cancel");
                        let marker = if rng.gen_bool() {
                            model.cancel_seq += 1;
                            Some(format!("c_{}", model.cancel_seq))
                        } else {
                            None
                        };
                        KernelEvent::CancelRequested {
                            target_turn_id: None,
                            pause_inbox: rng.gen_bool(),
                            marker,
                        }
                    }
                    OpKind::PermissionRequested => {
                        covered_ops.insert("PermissionRequested");
                        model.perm_seq += 1;
                        let generation = model.active_generation.unwrap_or(Generation(1));
                        let auto_resolve_at_ms = if rng.gen_bool() {
                            Some(model.now_ms + 200 + (rng.gen_range(15) as u64) * 100)
                        } else {
                            None
                        };
                        KernelEvent::AgentRequestedPermission {
                            generation,
                            request_id: format!("perm_{seed_idx}_{}", model.perm_seq),
                            tool_call_id: format!("tc_{}", model.perm_seq),
                            requested_at_ms: model.now_ms,
                            auto_resolve_at_ms,
                        }
                    }
                    OpKind::PermissionReplied => {
                        covered_ops.insert("PermissionReplied");
                        let request_id = if let Some(existing) =
                            model.pending_permissions.keys().next().cloned()
                        {
                            existing
                        } else {
                            format!("perm_missing_{step_idx}")
                        };
                        KernelEvent::UserRepliedPermission {
                            request_id,
                            selected_option_id: Some("allow_once".to_string()),
                            cancelled: rng.gen_bool(),
                        }
                    }
                    OpKind::AdvanceClock => {
                        covered_ops.insert("AdvanceClock");
                        let next_now = if let Some(min_deadline) =
                            state.earliest_permission_deadline_ms()
                            && rng.gen_bool()
                        {
                            min_deadline.saturating_add(rng.gen_range(50) as u64)
                        } else {
                            model
                                .now_ms
                                .saturating_add(100 + (rng.gen_range(8) as u64) * 250)
                        };
                        KernelEvent::AdvanceClock { now_ms: next_now }
                    }
                    OpKind::AgentEventVisible => {
                        covered_ops.insert("AgentEventVisible");
                        let generation = model.active_generation.unwrap_or(Generation(1));
                        let next_ms = model.now_ms.saturating_add(10);
                        if rng.gen_bool() {
                            KernelEvent::AgentOutputChunk {
                                generation,
                                text: format!("visible output step {step_idx}"),
                                observed_at_ms: next_ms,
                            }
                        } else {
                            KernelEvent::AgentPlanUpdated {
                                generation,
                                entries: vec![json!({"step": step_idx})],
                                observed_at_ms: next_ms,
                            }
                        }
                    }
                    OpKind::AgentEventWhitespace => {
                        covered_ops.insert("AgentEventWhitespace");
                        let generation = model.active_generation.unwrap_or(Generation(1));
                        KernelEvent::AgentOutputChunk {
                            generation,
                            text: "   \n\t  ".to_string(),
                            observed_at_ms: model.now_ms.saturating_add(5),
                        }
                    }
                    OpKind::AgentEventToolCall => {
                        covered_ops.insert("AgentEventToolCall");
                        let generation = model.active_generation.unwrap_or(Generation(1));
                        KernelEvent::AgentToolCallDetail {
                            generation,
                            tool_call_id: format!("tc_{step_idx}"),
                            title: Some("Running check".to_string()),
                            status: "completed".to_string(),
                            kind: Some("command".to_string()),
                            raw_input: None,
                            raw_output: None,
                            content: None,
                            meta: None,
                            locations: Vec::new(),
                            tool_name: None,
                            observed_at_ms: model.now_ms.saturating_add(5),
                        }
                    }
                    OpKind::AgentNativeActivity => {
                        covered_ops.insert("AgentNativeActivity");
                        let generation = model.active_generation.unwrap_or(Generation(1));
                        let activity = match rng.gen_range(4) {
                            0 => NativeSessionActivity::Running,
                            1 => NativeSessionActivity::RequiresAction,
                            2 => NativeSessionActivity::Background,
                            _ => NativeSessionActivity::Idle,
                        };
                        KernelEvent::AgentNativeActivityUpdated {
                            generation,
                            activity,
                        }
                    }
                    OpKind::TurnFinished => {
                        covered_ops.insert("TurnFinished");
                        let generation = model.active_generation.unwrap_or(Generation(1));
                        match rng.gen_range(5) {
                            0 => KernelEvent::AgentPromptFinished { generation },
                            1 => KernelEvent::AgentCrashed {
                                generation,
                                code: "acp_crash".to_string(),
                            },
                            2 => KernelEvent::AgentDisconnectedBeforeEvents { generation },
                            3 => KernelEvent::CancelDrainTimedOut { generation },
                            _ => {
                                if let Some(tid) = model.active_turn_id.clone() {
                                    KernelEvent::UserTurnBecameDurable { turn_id: tid }
                                } else {
                                    KernelEvent::SettlingCompleted { generation }
                                }
                            }
                        }
                    }
                    OpKind::CrashRecovery => {
                        covered_ops.insert("CrashRecovery");
                        KernelEvent::RecoverAfterCrash
                    }
                    OpKind::Archive => {
                        // Trigger Archive occasionally (not on every 1/12 roll early on) so
                        // sessions explore many turns before archiving, while still testing
                        // multiple post-archive steps per archived seed.
                        if step_idx > 120 && rng.gen_range(4) == 0 {
                            covered_ops.insert("Archive");
                            KernelEvent::ArchiveRequested
                        } else {
                            covered_ops.insert("AdvanceClock");
                            KernelEvent::AdvanceClock {
                                now_ms: model.now_ms.saturating_add(50),
                            }
                        }
                    }
                }
            };

            let prev_snapshot = state.clone();
            let (next_state, actions) = step(state, event.clone());
            assert_step_invariants(&model, &prev_snapshot, &event, &next_state, &actions);
            model.sync_from_post_step(&next_state);
            state = next_state;
        }
    }

    assert_eq!(
        covered_ops.len(),
        13,
        "all 13 operation categories must be exercised across 50x200 steps, got {covered_ops:?}"
    );

    // Exhaustively verify plan_finalization across every TurnOutcome x FinalizationContext boolean combination.
    let outcomes = [
        TurnOutcome::Completed,
        TurnOutcome::Silent,
        TurnOutcome::Canceled,
        TurnOutcome::Failed,
        TurnOutcome::Interrupted,
    ];
    for outcome in outcomes {
        for mask in 0..256u16 {
            let ctx = FinalizationContext {
                has_visible_output: (mask & 1) != 0,
                prompt_started: (mask & 2) != 0,
                has_pending_permissions: (mask & 4) != 0,
                has_native_background_work: (mask & 8) != 0,
                has_worktree_or_project: (mask & 16) != 0,
                is_delegated_child: (mask & 32) != 0,
                is_encrypted_workspace: (mask & 64) != 0,
                cancel_outcome_already_persisted: (mask & 128) != 0,
            };
            assert_finalization_three_invariants(outcome, ctx);
        }
    }
}
