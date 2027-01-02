use lody_kernel::{
    AcpOutputObservation, CANCEL_TAIL, ChildRejectReason, DEFAULT_PERMISSION_TIMEOUT_MS,
    DelegatedReceipt, FailureClassification, FinalizationContext, FinalizationStage,
    FrozenTurnInvocation, Generation, InboxAdmitOutcome, KernelAction, KernelEvent,
    LATE_STREAM_ACTIVITY_TTL_MS, MAX_BATCHED_RECEIPTS_PER_WAKE, MAX_CHILD_DELEGATION_DEPTH,
    NativeSessionActivity, PresencePublishReason, QueuePromotionAllocator, SessionPhase,
    SessionState, StartupProcessingRecoveryAction, StartupProcessingRecoveryInput, SteerOutcome,
    TurnOutcome, TurnSourceKind, TurnTerminalReason, WarmAgentHandle,
    allows_stale_acp_pre_event_retry, cancel_id_to_marker, canonical_cancel_marker,
    classify_turn_failure, deterministic_delegation_receipt_batch_id,
    deterministic_delegation_receipt_id, effective_permission_timeout_ms, is_visible_acp_update,
    plan_delegated_receipt, plan_finalization, plan_startup_processing_recovery, step,
    turn_id_matches_target,
};

fn human_turn(id: &str, prompt: &str) -> FrozenTurnInvocation {
    FrozenTurnInvocation {
        turn_id: id.to_string(),
        requester_user_id: "u_1".to_string(),
        prompt_text: prompt.to_string(),
        source: TurnSourceKind::Human,
        adapter_id: "codex".to_string(),
        mcp_selection_digest: "mcp_v1".to_string(),
        signed_intent_verified: true,
        from_inbox: false,
    }
}

fn automation_turn(id: &str) -> FrozenTurnInvocation {
    FrozenTurnInvocation {
        turn_id: id.to_string(),
        requester_user_id: "u_1".to_string(),
        prompt_text: "auto".to_string(),
        source: TurnSourceKind::HostAutomation,
        adapter_id: "codex".to_string(),
        mcp_selection_digest: "mcp_v1".to_string(),
        signed_intent_verified: true,
        from_inbox: true,
    }
}

fn agent_handle(id: &str) -> WarmAgentHandle {
    WarmAgentHandle {
        agent_instance_id: id.to_string(),
        adapter_id: "codex".to_string(),
        mcp_selection_digest: "mcp_v1".to_string(),
        owner_user_id: "u_1".to_string(),
        advertises_session_activity: false,
        reuse_policy: lody_kernel::WarmAgentReusePolicy::Reusable,
    }
}

#[test]
fn assumed_bounds_cap_child_depth_goal_turns_receipt_batch_and_stale_retries() {
    let root = SessionState::new("s_root", false, 0);
    let (_, a_ok) = step(
        root,
        KernelEvent::RequestChildSessionCreate {
            child_session_id: "s_child".to_string(),
        },
    );
    assert_eq!(
        a_ok,
        vec![KernelAction::ChildSessionAdmitted {
            child_session_id: "s_child".to_string(),
            child_depth: MAX_CHILD_DELEGATION_DEPTH,
        }]
    );

    let child = SessionState::new("s_child", false, MAX_CHILD_DELEGATION_DEPTH);
    let (_, a_reject) = step(
        child,
        KernelEvent::RequestChildSessionCreate {
            child_session_id: "s_grandchild".to_string(),
        },
    );
    assert_eq!(
        a_reject,
        vec![KernelAction::ChildSessionRejected {
            child_session_id: "s_grandchild".to_string(),
            reason: ChildRejectReason::MaxDepthExceeded,
        }]
    );

    let mut batch_state = SessionState::new("s_batch", false, 0);
    batch_state.default_requester_user_id = "u_1".to_string();
    for idx in 0..(MAX_BATCHED_RECEIPTS_PER_WAKE + 10) {
        batch_state.inbox.push_receipt(
            "s_batch",
            DelegatedReceipt {
                operation_id: format!("op_{idx}"),
                child_session_id: "c".to_string(),
                summary_preview: "done".to_string(),
                succeeded: true,
            },
        );
    }
    let claimed = batch_state
        .inbox
        .claim_next_for_execution("s_batch", "u_1", "codex", "mcp_v1", false)
        .expect("coalesced batch");
    assert_eq!(
        claimed.prompt_text.lines().count(),
        MAX_BATCHED_RECEIPTS_PER_WAKE
    );
    assert_eq!(batch_state.inbox.pending_receipts.len(), 10);

    let s0 = SessionState::new("s_retry", false, 0);
    let (s1, _) = step(
        s0,
        KernelEvent::SubmitInput {
            invocation: human_turn("t1", "hi"),
        },
    );
    let (s2, _) = step(
        s1,
        KernelEvent::AgentPrepared {
            generation: Generation(1),
            agent: agent_handle("a1"),
        },
    );
    let (s3, retry_actions) = step(
        s2,
        KernelEvent::AgentDisconnectedBeforeEvents {
            generation: Generation(1),
        },
    );
    assert!(retry_actions.iter().any(|a| matches!(
        a,
        KernelAction::PrepareNewAgent {
            generation: Generation(2),
            ..
        }
    )));
    let (s4, recovery_prepare_actions) = step(
        s3,
        KernelEvent::AgentPrepared {
            generation: Generation(2),
            agent: agent_handle("a2"),
        },
    );
    assert!(
        recovery_prepare_actions.contains(&KernelAction::PublishRunningPresence {
            reason: PresencePublishReason::StaleAcpRecovery,
        })
    );
    let (s5, second_disconnect_actions) = step(
        s4,
        KernelEvent::AgentDisconnectedBeforeEvents {
            generation: Generation(2),
        },
    );
    assert!(matches!(s5.phase, SessionPhase::Settling { .. }));
    assert!(
        !second_disconnect_actions
            .iter()
            .any(|a| matches!(a, KernelAction::PrepareNewAgent { .. }))
    );
}

#[test]
fn mutual_exclusion_pause_blocks_pre_queued_turns_and_automation_yields_to_human() {
    let s0 = SessionState::new("s_pause", false, 0);
    let (s1, _) = step(
        s0,
        KernelEvent::SubmitInput {
            invocation: human_turn("t1", "first"),
        },
    );
    let (s2, _) = step(
        s1,
        KernelEvent::AgentPrepared {
            generation: Generation(1),
            agent: agent_handle("a1"),
        },
    );
    let (s3, _) = step(
        s2,
        KernelEvent::SubmitInput {
            invocation: human_turn("t2_queued", "second"),
        },
    );
    let (s4, cancel_actions) = step(
        s3,
        KernelEvent::CancelRequested {
            target_turn_id: None,
            pause_inbox: true,
            marker: None,
        },
    );
    assert!(cancel_actions.contains(&KernelAction::InterruptAgent {
        generation: Generation(1),
    }));
    // Execution slot remains held until ACP prompt finishes.
    assert!(matches!(s4.phase, SessionPhase::Running(_)));
    let (s4b, _) = step(
        s4,
        KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        },
    );
    let (s5, post_cancel_actions) = step(
        s4b,
        KernelEvent::SettlingCompleted {
            generation: Generation(1),
        },
    );
    assert!(s5.inbox.paused);
    assert!(matches!(s5.phase, SessionPhase::Idle { .. }));
    assert!(!post_cancel_actions.iter().any(|a| matches!(
        a,
        KernelAction::PrepareNewAgent { .. } | KernelAction::ReuseWarmAgent { .. }
    )));

    let (s6, auto_while_paused_actions) = step(
        s5,
        KernelEvent::SubmitInput {
            invocation: automation_turn("t_auto"),
        },
    );
    assert!(s6.inbox.paused);
    assert!(auto_while_paused_actions.is_empty());

    let (s7, unpause_actions) = step(
        s6,
        KernelEvent::SubmitInput {
            invocation: human_turn("t3_fresh", "unpause"),
        },
    );
    assert!(!s7.inbox.paused);
    assert!(unpause_actions.iter().any(|a| matches!(
        a,
        KernelAction::ReuseWarmAgent { turn_id, .. } if turn_id == "t2_queued"
    )));
}

#[test]
fn mutual_exclusion_post_fence_uncertainty_barrier_and_unsigned_encrypted_inputs_never_execute() {
    let enc = SessionState::new("s_enc", true, 0);
    let mut unsigned = human_turn("t_unsigned", "spoof");
    unsigned.signed_intent_verified = false;
    let (enc_after, enc_actions) = step(
        enc,
        KernelEvent::SubmitInput {
            invocation: unsigned,
        },
    );
    assert!(matches!(enc_after.phase, SessionPhase::Idle { .. }));
    assert_eq!(
        enc_actions,
        vec![KernelAction::InputRejected {
            turn_id: "t_unsigned".to_string(),
            outcome: InboxAdmitOutcome::RejectedUnsignedEncryptedInput,
        }]
    );

    let s0 = SessionState::new("s_fence", false, 0);
    let (s1, _) = step(
        s0,
        KernelEvent::SubmitInput {
            invocation: human_turn("t_inflight", "run"),
        },
    );
    let (s2, _) = step(
        s1,
        KernelEvent::SubmitInput {
            invocation: human_turn("t_prepared", "wait"),
        },
    );
    let (s3, crash_actions) = step(s2, KernelEvent::RecoverAfterCrash);
    assert!(crash_actions.contains(&KernelAction::FinalizeTurn {
        turn_id: "t_inflight".to_string(),
        reason: TurnTerminalReason::StartupInterruptedUnknown,
        outcome: TurnOutcome::Interrupted,
    }));
    let (_, re_admit_actions) = step(
        s3.clone(),
        KernelEvent::SubmitInput {
            invocation: human_turn("t_inflight", "run"),
        },
    );
    assert_eq!(
        re_admit_actions,
        vec![KernelAction::InputRejected {
            turn_id: "t_inflight".to_string(),
            outcome: InboxAdmitOutcome::RejectedRetiredId,
        }]
    );
    assert!(matches!(
        &s3.phase,
        SessionPhase::Preparing { invocation, .. } if invocation.turn_id == "t_prepared"
    ));

    let (s4, _) = step(
        s3,
        KernelEvent::AgentPrepared {
            generation: Generation(2),
            agent: agent_handle("a1"),
        },
    );
    let (s5, _) = step(
        s4,
        KernelEvent::RequestSteer {
            invocation: human_turn("t_steer_uncertain", "steer"),
        },
    );
    let (s6, _) = step(
        s5,
        KernelEvent::SteerVerdictReceived {
            generation: Generation(2),
            outcome: SteerOutcome::Unknown,
        },
    );
    assert!(s6.inbox.retired_turn_ids.contains("t_steer_uncertain"));
    assert!(
        s6.inbox
            .entries
            .iter()
            .all(|e| e.invocation.turn_id != "t_steer_uncertain")
    );
}

#[test]
fn network_independent_history_gate_and_stuck_settling_never_block_local_progress() {
    let s0 = SessionState::new("s_offline", false, 0);
    let (s1, _) = step(
        s0,
        KernelEvent::SubmitInput {
            invocation: human_turn("t1", "offline work"),
        },
    );
    let (s2, _) = step(
        s1,
        KernelEvent::AgentPrepared {
            generation: Generation(1),
            agent: agent_handle("a1"),
        },
    );
    let (s3, pre_durable_actions) = step(
        s2,
        KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: "part-1".to_string(),
            observed_at_ms: 100,
        },
    );
    assert!(pre_durable_actions.is_empty());

    let (s4, durable_flush_actions) = step(
        s3,
        KernelEvent::UserTurnBecameDurable {
            turn_id: "t1".to_string(),
        },
    );
    assert_eq!(
        durable_flush_actions,
        vec![KernelAction::AppendAssistantOutput {
            turn_id: "t1".to_string(),
            text: "part-1".to_string(),
        }]
    );

    let (s5, _) = step(
        s4,
        KernelEvent::SubmitInput {
            invocation: human_turn("t2", "next offline work"),
        },
    );
    let (s6, _) = step(
        s5,
        KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        },
    );
    let (s7, timeout_actions) = step(
        s6,
        KernelEvent::SettlingTimedOut {
            generation: Generation(1),
        },
    );
    assert!(
        timeout_actions.contains(&KernelAction::DetachAgentBackgroundCleanup {
            agent_instance_id: "a1".to_string(),
        })
    );
    assert!(matches!(
        &s7.phase,
        SessionPhase::Preparing { invocation, .. } if invocation.turn_id == "t2"
    ));
}

#[test]
fn late_stream_lease_expires_at_ttl_wakes_blocked_automation_and_silent_turn_ignores_banner_text() {
    assert_eq!(
        classify_turn_failure(
            Some("agent_no_output"),
            Some("Agent produced no output before context window check")
        ),
        FailureClassification::SilentNoOutput
    );
    assert_eq!(
        classify_turn_failure(Some("model_error"), Some("Prompt is too long for model")),
        FailureClassification::ContextOverflow
    );

    let mut s = SessionState::new("s_late", false, 0);
    s.durable_user_turn_ids.insert("t1".to_string());
    let (s, _) = step(
        s,
        KernelEvent::SubmitInput {
            invocation: human_turn("t1", "hello"),
        },
    );
    let (s, _) = step(
        s,
        KernelEvent::AgentPrepared {
            generation: Generation(1),
            agent: agent_handle("a1"),
        },
    );
    let (s, _) = step(
        s,
        KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: "initial".to_string(),
            observed_at_ms: 1_000,
        },
    );
    let (s, _) = step(
        s,
        KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        },
    );
    let (s, _) = step(
        s,
        KernelEvent::SettlingCompleted {
            generation: Generation(1),
        },
    );
    assert!(!s.is_gc_protected(1_500));

    let (s, late_actions) = step(
        s,
        KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: "post-end-turn chunk".to_string(),
            observed_at_ms: 2_000,
        },
    );
    assert!(
        late_actions.contains(&KernelAction::PublishRunningPresence {
            reason: PresencePublishReason::LateStreamActivity,
        })
    );
    assert!(s.is_gc_protected(2_000 + LATE_STREAM_ACTIVITY_TTL_MS - 1));

    let (s, queued_auto_actions) = step(
        s,
        KernelEvent::SubmitInput {
            invocation: automation_turn("t_auto_blocked"),
        },
    );
    assert!(queued_auto_actions.is_empty());

    let (s, wake_actions) = step(
        s,
        KernelEvent::AdvanceClock {
            now_ms: 2_000 + LATE_STREAM_ACTIVITY_TTL_MS,
        },
    );
    assert!(wake_actions.contains(&KernelAction::ClearRunningPresence));
    assert!(wake_actions.iter().any(|a| matches!(
        a,
        KernelAction::ReuseWarmAgent { turn_id, .. } if turn_id == "t_auto_blocked"
    )));
    assert!(s.is_gc_protected(2_000 + LATE_STREAM_ACTIVITY_TTL_MS));

    let (s_reconciled, ended_actions) = step(
        SessionState::new("s_ended", false, 0),
        KernelEvent::ReconcileEndedInboxClaim {
            turn_id: "t_orphaned_claim".to_string(),
        },
    );
    assert!(ended_actions.contains(&KernelAction::FinalizeTurn {
        turn_id: "t_orphaned_claim".to_string(),
        reason: TurnTerminalReason::StartupInterruptedUnknown,
        outcome: TurnOutcome::Interrupted,
    }));
    let (_, retry_orphaned) = step(
        s_reconciled,
        KernelEvent::SubmitInput {
            invocation: human_turn("t_orphaned_claim", "replay"),
        },
    );
    assert_eq!(
        retry_orphaned,
        vec![KernelAction::InputRejected {
            turn_id: "t_orphaned_claim".to_string(),
            outcome: InboxAdmitOutcome::RejectedRetiredId,
        }]
    );
    let _ = NativeSessionActivity::Idle;
}

#[test]
fn schedule_planner_enforces_dst_skip_misfire_overlap_and_single_capacity_deferral() {
    use lody_kernel::{
        KernelMisfirePolicy, KernelOverlapPolicy, KernelScheduleDestination, KernelScheduleTrigger,
        MisfireDisposition, PlannedSlotOutcome, ScheduleRetryInput, ScheduleRetryVerdict,
        SlotPlanningContext, decide_planned_slot_outcome, decide_schedule_retry,
        evaluate_schedule_slot, next_schedule_slot, parse_rfc3339_millis, schedule_run_ids,
        schedule_run_key,
    };

    let dst_cron = KernelScheduleTrigger::Cron {
        expression: "30 2 * * *".to_string(),
        time_zone: "America/New_York".to_string(),
    };
    let before_spring_forward = parse_rfc3339_millis("2026-03-08T06:00:00Z").expect("ts");
    let next_slot = next_schedule_slot(&dst_cron, before_spring_forward, before_spring_forward)
        .expect("cron eval")
        .expect("next slot");
    let expected_march_9 = parse_rfc3339_millis("2026-03-09T06:30:00Z").expect("march 9");
    assert_eq!(next_slot, expected_march_9);

    let dom_or_dow = KernelScheduleTrigger::Cron {
        expression: "0 9 15 * MON".to_string(),
        time_zone: "UTC".to_string(),
    };
    let start_sun = parse_rfc3339_millis("2026-03-08T00:00:00Z").expect("sun");
    let mon_march_9 = parse_rfc3339_millis("2026-03-09T09:00:00Z").expect("mon");
    assert_eq!(
        next_schedule_slot(&dom_or_dow, start_sun, start_sun).expect("eval"),
        Some(mon_march_9)
    );

    let interval = KernelScheduleTrigger::Interval {
        every_ms: 300_000,
        anchor_at: "2026-04-08T09:00:00Z".to_string(),
    };
    let anchor = parse_rfc3339_millis("2026-04-08T09:00:00Z").expect("anchor");
    let late_now = anchor + 300_000 + 180_000;
    let skip_eval = evaluate_schedule_slot(&interval, KernelMisfirePolicy::Skip, anchor, late_now)
        .expect("skip eval");
    assert_eq!(skip_eval.latest_slot_ms, Some(anchor + 300_000));
    assert_eq!(
        skip_eval.misfire_disposition,
        Some(MisfireDisposition::Skip)
    );
    assert_eq!(
        decide_planned_slot_outcome(SlotPlanningContext {
            misfire_disposition: MisfireDisposition::Skip,
            overlap_policy: KernelOverlapPolicy::QueueOne,
            has_unfinished_auto_run: false,
            has_capacity_deferred_run: false,
        }),
        PlannedSlotOutcome::RecordSkipped {
            error_code: "MISFIRE",
        }
    );

    assert_eq!(
        decide_planned_slot_outcome(SlotPlanningContext {
            misfire_disposition: MisfireDisposition::Run,
            overlap_policy: KernelOverlapPolicy::Skip,
            has_unfinished_auto_run: true,
            has_capacity_deferred_run: false,
        }),
        PlannedSlotOutcome::RecordSkipped {
            error_code: "OVERLAP",
        }
    );
    assert_eq!(
        decide_planned_slot_outcome(SlotPlanningContext {
            misfire_disposition: MisfireDisposition::Run,
            overlap_policy: KernelOverlapPolicy::QueueOne,
            has_unfinished_auto_run: true,
            has_capacity_deferred_run: false,
        }),
        PlannedSlotOutcome::EnqueuePending {
            supersede_pending_auto_runs: true,
        }
    );

    assert_eq!(
        decide_schedule_retry(ScheduleRetryInput {
            attempts: 1,
            max_attempts: 3,
            planned_at_ms: 1_000,
            dispatch_max_age_ms: 3_600_000,
            now_ms: 5_000,
            is_capacity_exhausted: true,
            capacity_reset_at_ms: Some(90_000),
            other_run_already_deferred_for_capacity: false,
        }),
        ScheduleRetryVerdict::RetryAfter {
            next_attempt_at_ms: 35_000,
        }
    );
    assert_eq!(
        decide_schedule_retry(ScheduleRetryInput {
            attempts: 3,
            max_attempts: 3,
            planned_at_ms: 1_000,
            dispatch_max_age_ms: 3_600_000,
            now_ms: 5_000,
            is_capacity_exhausted: true,
            capacity_reset_at_ms: Some(90_000),
            other_run_already_deferred_for_capacity: true,
        }),
        ScheduleRetryVerdict::FailPermanent
    );

    let key = schedule_run_key("sch_1", "act_1", anchor);
    let own_ids_a = schedule_run_ids(
        &key,
        "sch_1",
        &KernelScheduleDestination::OwnSession { epoch: 2 },
    );
    let own_ids_b = schedule_run_ids(
        &schedule_run_key("sch_1", "act_1", anchor + 300_000),
        "sch_1",
        &KernelScheduleDestination::OwnSession { epoch: 2 },
    );
    assert_eq!(own_ids_a.session_id, own_ids_b.session_id);
    assert_ne!(own_ids_a.user_turn_id, own_ids_b.user_turn_id);
}

#[test]
fn automation_and_pr_poller_rules_enforce_error_caps_stop_barrier_and_lane_fairness() {
    use lody_kernel::{
        AUTOMATION_MAX_CONSECUTIVE_ERRORS, ContinuationGateDecision, ManagedRunExitOutcome,
        ManagedRunSummaryInput, PollTargetCandidate, TargetSessionGate, TokenBucketConfig,
        TokenConsumeOutcome, WaitCheckInput, WaitTransitionDecision, decide_continuation_gate,
        decide_wait_transition, format_managed_run_summary, select_due_targets_fairly,
        try_consume_scope_token,
    };

    for prior in 0..(AUTOMATION_MAX_CONSECUTIVE_ERRORS - 1) {
        let decision = decide_wait_transition(
            10_000,
            5_000,
            None,
            prior,
            WaitCheckInput::CheckFailed {
                error_message: "boom".to_string(),
            },
        );
        assert!(matches!(
            decision,
            WaitTransitionDecision::RescheduleWaiting {
                consecutive_errors,
                ..
            } if consecutive_errors == prior + 1
        ));
    }
    let fifth_failure = decide_wait_transition(
        10_000,
        5_000,
        None,
        AUTOMATION_MAX_CONSECUTIVE_ERRORS - 1,
        WaitCheckInput::CheckFailed {
            error_message: "boom".to_string(),
        },
    );
    assert!(matches!(
        fifth_failure,
        WaitTransitionDecision::FinalizeFailed {
            consecutive_errors: 5,
            ..
        }
    ));

    assert_eq!(
        decide_continuation_gate(TargetSessionGate::CollaborationStopped, 0, 20_000),
        ContinuationGateDecision::Block {
            reason: "target_stopped",
        }
    );

    let interrupted = format_managed_run_summary(&ManagedRunSummaryInput {
        command: "cargo".to_string(),
        args: vec!["test".to_string()],
        cwd: Some("apps/cli-rs".to_string()),
        log_path: "/tmp/w1.log".to_string(),
        started_at_ms: Some(1_000),
        pid: Some(4242),
        ended_at_ms: 6_000,
        outcome: ManagedRunExitOutcome::Interrupted,
        exit_code: None,
        signal: None,
        error: None,
        tail: String::new(),
        log_truncated: false,
    });
    assert!(interrupted.resume_text.contains("did not run it again"));
    assert!(interrupted.resume_text.contains("(pid 4242)"));

    let candidates = vec![
        PollTargetCandidate {
            target_key: "repo_a#1".to_string(),
            repo_lane: "repo_a".to_string(),
            last_success_at_ms: Some(1_000),
            last_attempt_at_ms: None,
            interval_ms: 1_000,
            attempt_floor_ms: 500,
            repo_cooldown_until_ms: None,
        },
        PollTargetCandidate {
            target_key: "repo_a#2".to_string(),
            repo_lane: "repo_a".to_string(),
            last_success_at_ms: Some(1_100),
            last_attempt_at_ms: None,
            interval_ms: 1_000,
            attempt_floor_ms: 500,
            repo_cooldown_until_ms: None,
        },
        PollTargetCandidate {
            target_key: "repo_b#9".to_string(),
            repo_lane: "repo_b".to_string(),
            last_success_at_ms: Some(1_500),
            last_attempt_at_ms: None,
            interval_ms: 1_000,
            attempt_floor_ms: 500,
            repo_cooldown_until_ms: None,
        },
    ];
    assert_eq!(
        select_due_targets_fairly(&candidates, 5_000, 2),
        vec!["repo_a#1".to_string(), "repo_b#9".to_string()]
    );

    let cfg = TokenBucketConfig {
        capacity: 2.0,
        refill_per_sec: 1.0,
    };
    let TokenConsumeOutcome::Granted { next_state: s1 } =
        try_consume_scope_token(None, cfg, 2.0, 1_000)
    else {
        panic!("expected initial grant");
    };
    let TokenConsumeOutcome::Throttled { retry_at_ms, .. } =
        try_consume_scope_token(Some(&s1), cfg, 1.0, 1_200)
    else {
        panic!("expected throttle");
    };
    assert!(retry_at_ms >= 2_000);
}

#[test]
fn plan_finalization_enforces_full_outcome_matrix_and_three_ordering_invariants() {
    let idx_of = |stages: &[FinalizationStage], target: FinalizationStage| -> usize {
        stages
            .iter()
            .position(|s| *s == target)
            .unwrap_or_else(|| panic!("missing stage {target:?} in {stages:?}"))
    };

    assert_eq!(
        CANCEL_TAIL,
        [FinalizationStage::SyncGitState, FinalizationStage::SetIdle]
    );

    // 1. Canceled: cancel perms first, then drain, then PersistCancelOutcome < EndAcpState,
    // and ReleaseTurnSlot < PublishCompletionNotification.
    let canceled = plan_finalization(
        TurnOutcome::Canceled,
        FinalizationContext {
            has_visible_output: false,
            prompt_started: true,
            has_worktree_or_project: true,
            is_delegated_child: true,
            has_native_background_work: false,
            has_pending_permissions: true,
            is_encrypted_workspace: false,
            cancel_outcome_already_persisted: false,
        },
    );
    assert!(canceled.contains(&FinalizationStage::CancelPendingPermissions));
    assert!(canceled.contains(&FinalizationStage::DrainAcpTurn));
    assert!(
        idx_of(&canceled, FinalizationStage::CancelPendingPermissions)
            < idx_of(&canceled, FinalizationStage::PersistCancelOutcome)
    );
    assert!(
        idx_of(&canceled, FinalizationStage::PersistCancelOutcome)
            < idx_of(&canceled, FinalizationStage::EndAcpState)
    );
    assert_eq!(
        canceled.last().copied(),
        Some(FinalizationStage::ReleaseTurnSlot)
    );
    assert!(!canceled.contains(&FinalizationStage::PublishCompletionNotification));

    // 2. Completed & Silent: EvaluateVisibleOutput < EndAcpState and ReleaseTurnSlot < AwaitNativeWork < PublishCompletionNotification.
    for (outcome, has_vis) in [(TurnOutcome::Completed, true), (TurnOutcome::Silent, false)] {
        let stages = plan_finalization(
            outcome,
            FinalizationContext {
                has_visible_output: has_vis,
                prompt_started: true,
                has_worktree_or_project: true,
                is_delegated_child: false,
                has_native_background_work: true,
                has_pending_permissions: false,
                is_encrypted_workspace: false,
                cancel_outcome_already_persisted: false,
            },
        );
        assert!(
            idx_of(&stages, FinalizationStage::EvaluateVisibleOutput)
                < idx_of(&stages, FinalizationStage::EndAcpState)
        );
        if outcome == TurnOutcome::Silent {
            assert!(
                idx_of(&stages, FinalizationStage::EvaluateVisibleOutput)
                    < idx_of(&stages, FinalizationStage::RecordSilentFailure)
            );
            assert!(
                idx_of(&stages, FinalizationStage::RecordSilentFailure)
                    < idx_of(&stages, FinalizationStage::EndAcpState)
            );
            assert!(
                idx_of(&stages, FinalizationStage::ReleaseTurnSlot)
                    < idx_of(&stages, FinalizationStage::PublishCompletionNotification)
            );
        } else {
            assert!(
                idx_of(&stages, FinalizationStage::ReleaseTurnSlot)
                    < idx_of(&stages, FinalizationStage::AwaitNativeWorkSettlement)
            );
            assert!(
                idx_of(&stages, FinalizationStage::AwaitNativeWorkSettlement)
                    < idx_of(&stages, FinalizationStage::PublishCompletionNotification)
            );
        }
    }

    // 3. Failed & Interrupted cover all terminal outcomes deterministically.
    let failed = plan_finalization(
        TurnOutcome::Failed,
        FinalizationContext {
            has_visible_output: false,
            prompt_started: true,
            has_worktree_or_project: false,
            is_delegated_child: false,
            has_native_background_work: false,
            has_pending_permissions: false,
            is_encrypted_workspace: false,
            cancel_outcome_already_persisted: false,
        },
    );
    assert!(
        idx_of(&failed, FinalizationStage::PersistFailedOutcome)
            < idx_of(&failed, FinalizationStage::EndAcpState)
    );
    assert!(!failed.contains(&FinalizationStage::CaptureTurnDiff));
    assert!(!failed.contains(&FinalizationStage::SyncGitState));

    let interrupted = plan_finalization(
        TurnOutcome::Interrupted,
        FinalizationContext {
            has_visible_output: false,
            prompt_started: true,
            has_worktree_or_project: false,
            is_delegated_child: false,
            has_native_background_work: false,
            has_pending_permissions: false,
            is_encrypted_workspace: false,
            cancel_outcome_already_persisted: false,
        },
    );
    assert!(
        idx_of(&interrupted, FinalizationStage::RecoverInterruptedTurn)
            < idx_of(&interrupted, FinalizationStage::EndAcpState)
    );
}

#[test]
fn visible_acp_output_table_matches_ts_is_visible_acp_update() {
    assert!(!is_visible_acp_update(&AcpOutputObservation::MessageText {
        text: "   \n\t ".to_string(),
    }));
    assert!(is_visible_acp_update(&AcpOutputObservation::MessageText {
        text: " hi ".to_string(),
    }));
    assert!(!is_visible_acp_update(&AcpOutputObservation::ThoughtText {
        text: "\u{00a0}  ".to_string(),
    }));
    assert!(is_visible_acp_update(&AcpOutputObservation::ThoughtText {
        text: "step 1".to_string(),
    }));
    assert!(is_visible_acp_update(&AcpOutputObservation::MessageNonText));
    assert!(!is_visible_acp_update(&AcpOutputObservation::ToolCall {
        tool_call_id: "".to_string(),
    }));
    assert!(is_visible_acp_update(&AcpOutputObservation::ToolCall {
        tool_call_id: "tc_1".to_string(),
    }));
    assert!(!is_visible_acp_update(
        &AcpOutputObservation::PlanMarkdown {
            content: "   ".to_string(),
        }
    ));
    assert!(is_visible_acp_update(&AcpOutputObservation::PlanEntries {
        count: 1,
    }));
    assert!(!is_visible_acp_update(
        &AcpOutputObservation::SubagentOutput {
            child: Box::new(AcpOutputObservation::MessageNonText),
        }
    ));
    assert!(is_visible_acp_update(
        &AcpOutputObservation::SubagentOutput {
            child: Box::new(AcpOutputObservation::ToolCall {
                tool_call_id: "sub_tc".to_string(),
            }),
        }
    ));
}

#[test]
fn dispatch_receipts_queue_allocator_and_crash_recovery_are_deterministic() {
    // Manual Stop never emits a delegated receipt.
    assert!(
        plan_delegated_receipt(
            "parent_1",
            "op_42",
            "child_1",
            TurnOutcome::Canceled,
            "stopped"
        )
        .is_none()
    );
    let ok_receipt = plan_delegated_receipt(
        "parent_1",
        "op_42",
        "child_1",
        TurnOutcome::Completed,
        "done",
    )
    .expect("completed child emits receipt");
    assert!(ok_receipt.succeeded);

    // Receipt & batch IDs depend deterministically on (requesterSessionId, operationId) across restarts.
    let id_a = deterministic_delegation_receipt_id("parent_1", "op_42");
    let id_b = deterministic_delegation_receipt_id("parent_1", "op_42");
    let id_other = deterministic_delegation_receipt_id("parent_2", "op_42");
    assert_eq!(id_a, id_b);
    assert_ne!(id_a, id_other);

    let batch_a = deterministic_delegation_receipt_batch_id("parent_1", &["op_1", "op_2"]);
    let batch_b = deterministic_delegation_receipt_batch_id("parent_1", &["op_1", "op_2"]);
    let batch_other = deterministic_delegation_receipt_batch_id("parent_2", &["op_1", "op_2"]);
    assert_eq!(batch_a, batch_b);
    assert_ne!(batch_a, batch_other);

    // Same-millisecond queue promotion IDs never collide.
    let mut alloc = QueuePromotionAllocator::default();
    assert_eq!(alloc.next_turn_id(5_000), "queued-5000");
    assert_eq!(alloc.next_turn_id(5_000), "queued-5000-1");
    assert_eq!(alloc.next_turn_id(5_001), "queued-5001");

    // Plaintext crash recovery settles to stopped + continuation; encrypted settles to failed + notice without continuation.
    let plain_action = plan_startup_processing_recovery(&StartupProcessingRecoveryInput {
        turn_id: "u_crash".to_string(),
        workspace_encrypted: false,
        is_archived: false,
        has_newer_turn: false,
        has_queued_input: false,
        continuation_already_exists: false,
    });
    assert_eq!(
        plain_action,
        StartupProcessingRecoveryAction::PlaintextSettleStoppedAndClearProcessing {
            turn_id: "u_crash".to_string(),
            continuation_turn_id: Some("lody-continue-u_crash".to_string()),
        }
    );

    let enc_action = plan_startup_processing_recovery(&StartupProcessingRecoveryInput {
        turn_id: "u_crash".to_string(),
        workspace_encrypted: true,
        is_archived: false,
        has_newer_turn: false,
        has_queued_input: false,
        continuation_already_exists: false,
    });
    assert!(matches!(
        enc_action,
        StartupProcessingRecoveryAction::EncryptedMarkFailedAndClearProcessing {
            reason_code: "session_interrupted",
            ..
        }
    ));
}

#[test]
fn policy_and_kernel_step_enforce_retry_exclusions_perm_timeout_and_out_of_turn_updates() {
    assert_eq!(DEFAULT_PERMISSION_TIMEOUT_MS, None);
    assert_eq!(
        effective_permission_timeout_ms(DEFAULT_PERMISSION_TIMEOUT_MS, None, 1_000),
        None
    );
    assert_eq!(
        effective_permission_timeout_ms(DEFAULT_PERMISSION_TIMEOUT_MS, Some(5_000), 1_000),
        Some(4_000)
    );
    // autoResolveAt cannot extend beyond an explicit cap.
    assert_eq!(
        effective_permission_timeout_ms(Some(10_000), Some(9_999_999), 1_000),
        Some(10_000)
    );

    // Stale ACP pre-event retry excludes encrypted workspaces, inbox turns, and batches.
    assert!(allows_stale_acp_pre_event_retry(
        TurnSourceKind::Human,
        false,
        false,
        false,
        0,
        false
    ));
    assert!(!allows_stale_acp_pre_event_retry(
        TurnSourceKind::Human,
        true,
        false,
        false,
        0,
        false
    ));
    assert!(!allows_stale_acp_pre_event_retry(
        TurnSourceKind::Human,
        false,
        true,
        false,
        0,
        false
    ));
    assert!(!allows_stale_acp_pre_event_retry(
        TurnSourceKind::DelegatedReceiptBatch,
        false,
        false,
        false,
        0,
        false
    ));

    // Step test: permission timeout via AdvanceClock, cancel-perm-before-interrupt, and out-of-turn config updates.
    let mut s = SessionState::new("s_step", false, 0);
    s.permission_timeout_ms = Some(500);
    s.last_observed_clock_ms = 1_000;
    let (s, _) = step(
        s,
        KernelEvent::SubmitInput {
            invocation: human_turn("t1", "hello"),
        },
    );
    let (s, _) = step(
        s,
        KernelEvent::AgentPrepared {
            generation: Generation(1),
            agent: agent_handle("a1"),
        },
    );
    let (s, perm_actions) = step(
        s,
        KernelEvent::AgentRequestedPermission {
            generation: Generation(1),
            request_id: "req_1".to_string(),
            tool_call_id: "tc_1".to_string(),
            requested_at_ms: 1_000,
            auto_resolve_at_ms: Some(1_200),
        },
    );
    assert!(perm_actions.iter().any(|a| matches!(
        a,
        KernelAction::PublishRunningPresence {
            reason: PresencePublishReason::WaitingPermission
        }
    )));
    // Advance clock past autoResolveAt -> auto-cancelled!
    let (s, timeout_actions) = step(s, KernelEvent::AdvanceClock { now_ms: 1_250 });
    assert!(timeout_actions.iter().any(|a| matches!(
        a,
        KernelAction::CancelPendingPermission { request_id, .. } if request_id == "req_1"
    )));
    assert!(timeout_actions.iter().any(|a| matches!(
        a,
        KernelAction::PublishRunningPresence {
            reason: PresencePublishReason::TurnStarted
        }
    )));

    // Holding a pending permission clears its deadline so AdvanceClock does not cancel it.
    let (s, _) = step(
        s,
        KernelEvent::AgentRequestedPermission {
            generation: Generation(1),
            request_id: "req_hold".to_string(),
            tool_call_id: "tc_hold".to_string(),
            requested_at_ms: 1_260,
            auto_resolve_at_ms: Some(1_290),
        },
    );
    let (s, _) = step(
        s,
        KernelEvent::HoldPendingPermission {
            request_id: "req_hold".to_string(),
        },
    );
    assert_eq!(s.earliest_permission_deadline_ms(), None);
    let (s, held_clock_actions) = step(s, KernelEvent::AdvanceClock { now_ms: 2_000 });
    assert!(
        !held_clock_actions
            .iter()
            .any(|a| matches!(a, KernelAction::CancelPendingPermission { request_id, .. } if request_id == "req_hold"))
    );
    let (s, _) = step(
        s,
        KernelEvent::UserRepliedPermission {
            request_id: "req_hold".to_string(),
            selected_option_id: Some("answer".to_string()),
            cancelled: false,
        },
    );

    // Re-open another permission and verify CancelRequested cancels permission strictly BEFORE InterruptAgent.
    let (s, _) = step(
        s,
        KernelEvent::AgentRequestedPermission {
            generation: Generation(1),
            request_id: "req_2".to_string(),
            tool_call_id: "tc_2".to_string(),
            requested_at_ms: 1_300,
            auto_resolve_at_ms: None,
        },
    );
    let (s, cancel_actions) = step(
        s,
        KernelEvent::CancelRequested {
            target_turn_id: None,
            pause_inbox: true,
            marker: None,
        },
    );
    let cancel_perm_idx = cancel_actions
        .iter()
        .position(|a| matches!(a, KernelAction::CancelPendingPermission { request_id, .. } if request_id == "req_2"))
        .expect("CancelPendingPermission emitted");
    let interrupt_idx = cancel_actions
        .iter()
        .position(|a| matches!(a, KernelAction::InterruptAgent { .. }))
        .expect("InterruptAgent emitted");
    let persist_cancel_idx = cancel_actions
        .iter()
        .position(|a| matches!(a, KernelAction::PersistEarlyCancelOutcome { .. }))
        .expect("PersistEarlyCancelOutcome emitted");
    assert!(cancel_perm_idx < interrupt_idx);
    assert!(interrupt_idx < persist_cancel_idx);

    let (s, _) = step(
        s,
        KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        },
    );
    let (s, _) = step(
        s,
        KernelEvent::SettlingCompleted {
            generation: Generation(1),
        },
    );
    assert!(matches!(s.phase, SessionPhase::Idle { .. }));

    // Out-of-turn commands/config persist even while Idle.
    let cmds_val = serde_json::json!([{ "name": "compact" }]);
    let opts_val = serde_json::json!([{ "id": "model", "currentValue": "gpt-5" }]);
    let (s, cmd_actions) = step(
        s,
        KernelEvent::AgentAvailableCommandsUpdated {
            generation: Generation(1),
            commands: cmds_val.clone(),
        },
    );
    assert!(cmd_actions.iter().any(|a| matches!(
        a,
        KernelAction::PersistSessionRuntimeConfig {
            available_commands: Some(v),
            ..
        } if v == &cmds_val
    )));
    let (_s, opt_actions) = step(
        s,
        KernelEvent::AgentConfigOptionsUpdated {
            generation: Generation(1),
            config_options: opts_val.clone(),
        },
    );
    assert!(opt_actions.iter().any(|a| matches!(
        a,
        KernelAction::PersistSessionRuntimeConfig {
            config_options: Some(v),
            ..
        } if v == &opts_val
    )));
}

#[test]
fn l06_finish_running_retires_in_flight_steer_across_prompt_finish_drain_timeout_and_disconnect() {
    fn running_session_with_waiting_steer(
        workspace_encrypted: bool,
        steer_turn_id: &str,
    ) -> SessionState {
        let mut s = SessionState::new("s_l06", workspace_encrypted, 0);
        s.default_requester_user_id = "u_1".to_string();
        let (s, _) = step(
            s,
            KernelEvent::SubmitInput {
                invocation: human_turn("t_main", "primary"),
            },
        );
        let (s, _) = step(
            s,
            KernelEvent::AgentPrepared {
                generation: Generation(1),
                agent: agent_handle("a_1"),
            },
        );
        let (s, steer_actions) = step(
            s,
            KernelEvent::RequestSteer {
                invocation: human_turn(steer_turn_id, "steer"),
            },
        );
        assert!(steer_actions.iter().any(|a| matches!(
            a,
            KernelAction::SendAgentSteer {
                generation: Generation(1),
                steer_turn_id: tid,
                ..
            } if tid == steer_turn_id
        )));
        assert!(matches!(
            &s.phase,
            SessionPhase::Running(r) if !matches!(r.steer_flight, lody_kernel::SteerFlightState::None)
        ));
        s
    }

    // 1. AgentPromptFinished retires in-flight steer replacement turn ID and blocks late verdict/re-admit.
    {
        let s = running_session_with_waiting_steer(false, "t_steer_finish");
        let (s, actions) = step(
            s,
            KernelEvent::AgentPromptFinished {
                generation: Generation(1),
            },
        );
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::BeginSettling { .. }))
        );
        assert!(matches!(s.phase, SessionPhase::Settling { .. }));
        assert!(s.inbox.retired_turn_ids.contains("t_steer_finish"));
        let (s, late_actions) = step(
            s,
            KernelEvent::SteerVerdictReceived {
                generation: Generation(1),
                outcome: SteerOutcome::Applied,
            },
        );
        assert!(late_actions.is_empty());
        let (s, _) = step(
            s,
            KernelEvent::SettlingCompleted {
                generation: Generation(1),
            },
        );
        let (_s, dup_actions) = step(
            s,
            KernelEvent::SubmitInput {
                invocation: human_turn("t_steer_finish", "replay"),
            },
        );
        assert!(dup_actions.iter().any(|a| matches!(
            a,
            KernelAction::InputRejected {
                turn_id,
                ..
            } if turn_id == "t_steer_finish"
        )));
    }

    // 2. CancelDrainTimedOut retires in-flight steer replacement turn ID.
    {
        let s = running_session_with_waiting_steer(false, "t_steer_timeout");
        let (s, _) = step(
            s,
            KernelEvent::CancelRequested {
                target_turn_id: None,
                pause_inbox: false,
                marker: None,
            },
        );
        let (s, actions) = step(
            s,
            KernelEvent::CancelDrainTimedOut {
                generation: Generation(1),
            },
        );
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::BeginSettling { .. }))
        );
        assert!(matches!(s.phase, SessionPhase::Settling { .. }));
        assert!(s.inbox.retired_turn_ids.contains("t_steer_timeout"));
    }

    // 3. AgentDisconnectedBeforeEvents (both retryable plaintext and terminal encrypted) retires in-flight steer.
    {
        let s_retry = running_session_with_waiting_steer(false, "t_steer_disc_retry");
        let (s_retry, actions_retry) = step(
            s_retry,
            KernelEvent::AgentDisconnectedBeforeEvents {
                generation: Generation(1),
            },
        );
        assert!(matches!(s_retry.phase, SessionPhase::Preparing { .. }));
        assert!(
            actions_retry
                .iter()
                .any(|a| matches!(a, KernelAction::PrepareNewAgent { .. }))
        );
        assert!(
            s_retry
                .inbox
                .retired_turn_ids
                .contains("t_steer_disc_retry")
        );

        let s_fail = running_session_with_waiting_steer(true, "t_steer_disc_fail");
        let (s_fail, actions_fail) = step(
            s_fail,
            KernelEvent::AgentDisconnectedBeforeEvents {
                generation: Generation(1),
            },
        );
        assert!(matches!(s_fail.phase, SessionPhase::Settling { .. }));
        assert!(
            actions_fail
                .iter()
                .any(|a| matches!(a, KernelAction::BeginSettling { .. }))
        );
        assert!(s_fail.inbox.retired_turn_ids.contains("t_steer_disc_fail"));
    }
}

#[test]
fn d04_kernel_cancel_validates_target_turn_id_dedups_markers_and_guards_pause_inbox() {
    assert!(turn_id_matches_target("turn_b", "turn_b"));
    assert!(turn_id_matches_target("turn_b", "assistant-turn_b"));
    assert!(turn_id_matches_target("turn_b", "assistant:turn_b"));
    assert!(!turn_id_matches_target("turn_b", "turn_a"));
    assert!(!turn_id_matches_target("turn_b", "assistant-turn_a"));
    assert!(!turn_id_matches_target("turn_b", "assistant:"));
    assert_eq!(
        canonical_cancel_marker("  cancel-request:c1 "),
        Some("cancel-request:c1".to_string())
    );
    assert_eq!(
        cancel_id_to_marker("c1"),
        Some("cancel-request:c1".to_string())
    );
    assert_eq!(
        cancel_id_to_marker("cancel-request:c1"),
        Some("cancel-request:c1".to_string())
    );

    let s = SessionState::new("s_d04", false, 0);
    let (s1, _) = step(
        s,
        KernelEvent::SubmitInput {
            invocation: human_turn("turn_b", "run B"),
        },
    );
    let (s2, _) = step(
        s1,
        KernelEvent::AgentPrepared {
            generation: Generation(1),
            agent: agent_handle("a1"),
        },
    );
    assert!(matches!(
        s2.phase,
        SessionPhase::Running(ref running) if running.invocation.turn_id == "turn_b"
    ));

    // Stale target turnId must be rejected without interrupting turn_b, pausing inbox, or burning marker.
    let (s3, stale_actions) = step(
        s2,
        KernelEvent::CancelRequested {
            target_turn_id: Some("turn_a".to_string()),
            pause_inbox: true,
            marker: Some("cancel-request:c-stale".to_string()),
        },
    );
    assert!(stale_actions.is_empty());
    assert!(matches!(
        s3.phase,
        SessionPhase::Running(ref running) if running.invocation.turn_id == "turn_b"
    ));
    assert!(!s3.inbox.paused);

    // Matching assistant-prefixed target turnId interrupts without forcing pause_inbox when false.
    let (s4, match_actions) = step(
        s3,
        KernelEvent::CancelRequested {
            target_turn_id: Some("assistant:turn_b".to_string()),
            pause_inbox: false,
            marker: Some("cancel-request:c2".to_string()),
        },
    );
    assert!(
        match_actions
            .iter()
            .any(|a| matches!(a, KernelAction::InterruptAgent { .. }))
    );
    assert!(!s4.inbox.paused);

    // Finish settling turn_b so a fresh turn_c can run, then replay duplicate marker c2 -> ignored.
    let (s5, _) = step(
        s4,
        KernelEvent::AgentPromptFinished {
            generation: Generation(1),
        },
    );
    let (s6, _) = step(
        s5,
        KernelEvent::SettlingCompleted {
            generation: Generation(1),
        },
    );
    let (s7, _) = step(
        s6,
        KernelEvent::SubmitInput {
            invocation: human_turn("turn_c", "run C"),
        },
    );
    assert!(
        matches!(
            s7.phase,
            SessionPhase::Preparing { ref invocation, .. } if invocation.turn_id == "turn_c"
        ) || matches!(
            s7.phase,
            SessionPhase::Running(ref running) if running.invocation.turn_id == "turn_c"
        )
    );
    let (s8, dup_actions) = step(
        s7,
        KernelEvent::CancelRequested {
            target_turn_id: None,
            pause_inbox: true,
            marker: Some("cancel-request:c2".to_string()),
        },
    );
    assert!(dup_actions.is_empty());
    assert!(!s8.inbox.paused);

    // Valid omitted target_turn_id with fresh request cancels turn_c and pauses inbox.
    let (s9, untargeted_actions) = step(
        s8,
        KernelEvent::CancelRequested {
            target_turn_id: None,
            pause_inbox: true,
            marker: None,
        },
    );
    assert!(
        untargeted_actions
            .iter()
            .any(|a| matches!(a, KernelAction::InterruptAgent { .. }))
    );
    assert!(s9.inbox.paused);
    let _ = s9;
}

#[test]
fn cancel_requested_interrupts_live_out_of_turn_work_and_leaves_quiet_idle_warm_agent_alone() {
    let finish = |state, turn_id, generation, agent, text: Option<(&str, u64)>| {
        let (s, _) = step(
            state,
            KernelEvent::SubmitInput {
                invocation: human_turn(turn_id, "run"),
            },
        );
        let (mut s, _) = step(s, KernelEvent::AgentPrepared { generation, agent });
        if let Some((t, ms)) = text {
            s = step(
                s,
                KernelEvent::AgentOutputChunk {
                    generation,
                    text: t.to_string(),
                    observed_at_ms: ms,
                },
            )
            .0;
        }
        let (s, _) = step(s, KernelEvent::AgentPromptFinished { generation });
        step(s, KernelEvent::SettlingCompleted { generation }).0
    };
    let cancel = |state, target: Option<&str>, marker: &str| {
        step(
            state,
            KernelEvent::CancelRequested {
                target_turn_id: target.map(str::to_string),
                pause_inbox: false,
                marker: Some(marker.to_string()),
            },
        )
    };

    let mut s = SessionState::new("s_oot_cancel", false, 0);
    s.last_observed_clock_ms = 10_000;

    // 1. Late stream after Completed: stale target ignored; matching target interrupts Generation(1).
    s = finish(
        s,
        "turn_1",
        Generation(1),
        agent_handle("a1"),
        Some(("hello", 10_100)),
    );
    s = step(
        s,
        KernelEvent::AgentOutputChunk {
            generation: Generation(1),
            text: "late".to_string(),
            observed_at_ms: 10_200,
        },
    )
    .0;
    let (s, stale) = cancel(s, Some("assistant-stale"), "cancel-request:stale");
    assert!(stale.is_empty() && s.has_live_out_of_turn_work(10_200));

    let (s, late) = cancel(s, Some("assistant-turn_1"), "cancel-request:late");
    assert!(late.contains(&KernelAction::InterruptAgent {
        generation: Generation(1)
    }));
    assert!(
        late.contains(&KernelAction::ClearRunningPresence) && !s.has_live_out_of_turn_work(10_200)
    );

    // 2. Quiet idle warm session must not be interrupted.
    let (mut s, quiet) = cancel(s, None, "cancel-request:quiet");
    assert!(
        !quiet
            .iter()
            .any(|a| matches!(a, KernelAction::InterruptAgent { .. }))
    );

    // 3. SilentNoOutput (retained_turn = None) + NativeRunning: blank target rejected; fallback interrupts Generation(2).
    let mut native_agent = agent_handle("a1");
    native_agent.advertises_session_activity = true;
    s = finish(s, "turn_2", Generation(2), native_agent, None);
    s = step(
        s,
        KernelEvent::AgentNativeActivityUpdated {
            generation: Generation(2),
            activity: NativeSessionActivity::Running,
        },
    )
    .0;
    assert!(!s.cancel_target_matches("   "));
    let (s, native) = cancel(s, Some("s_oot_cancel"), "cancel-request:native");
    assert!(native.contains(&KernelAction::InterruptAgent {
        generation: Generation(2)
    }));
    assert_eq!(s.native_activity, NativeSessionActivity::Idle);
}

#[test]
fn retire_after_turn_agent_waits_for_native_work_then_retires_and_is_never_reused() {
    let run_turn_with_quarantined_agent = |activity: NativeSessionActivity| {
        let s0 = SessionState::new("s_quarantine", false, 0);
        let (s1, prep_actions) = step(
            s0,
            KernelEvent::SubmitInput {
                invocation: human_turn("t1", "hi"),
            },
        );
        let gen1 = match prep_actions.as_slice() {
            [KernelAction::PrepareNewAgent { generation, .. }] => *generation,
            other => panic!("expected PrepareNewAgent, got {other:?}"),
        };
        let mut quarantined = agent_handle("a_quarantined");
        quarantined.reuse_policy = lody_kernel::WarmAgentReusePolicy::RetireAfterTurn;
        quarantined.advertises_session_activity = true;
        let (mut s2, _) = step(
            s1,
            KernelEvent::AgentPrepared {
                generation: gen1,
                agent: quarantined,
            },
        );
        s2.native_activity = activity;
        let (s2, _) = step(
            s2,
            KernelEvent::AgentOutputChunk {
                generation: gen1,
                text: "working".to_string(),
                observed_at_ms: 100,
            },
        );
        let (s3, finish_actions) = step(s2, KernelEvent::AgentPromptFinished { generation: gen1 });
        (gen1, s3, finish_actions)
    };

    // Case A: no active native work -> retires immediately on SettlingCompleted.
    let (gen_idle, s3_idle, finish_idle) =
        run_turn_with_quarantined_agent(NativeSessionActivity::Idle);
    assert!(finish_idle.iter().any(|a| matches!(
        a,
        KernelAction::BeginSettling { finalization_ctx, .. }
            if !finalization_ctx.has_native_background_work
    )));
    let (s4_idle, settle_idle) = step(
        s3_idle,
        KernelEvent::SettlingCompleted {
            generation: gen_idle,
        },
    );
    assert!(settle_idle.iter().any(|a| matches!(
        a,
        KernelAction::RetireAgent { agent_instance_id } if agent_instance_id == "a_quarantined"
    )));
    assert!(matches!(
        s4_idle.phase,
        SessionPhase::Idle {
            warm_agent: None,
            ..
        }
    ));

    // Case B: active native work -> keeps agent alive until native activity goes Idle.
    let (gen_run, s3_run, finish_run) =
        run_turn_with_quarantined_agent(NativeSessionActivity::Running);
    assert!(finish_run.iter().any(|a| matches!(
        a,
        KernelAction::BeginSettling { finalization_ctx, .. }
            if finalization_ctx.has_native_background_work
    )));
    let (s4_run, settle_run) = step(
        s3_run,
        KernelEvent::SettlingCompleted {
            generation: gen_run,
        },
    );
    assert!(
        !settle_run
            .iter()
            .any(|a| matches!(a, KernelAction::RetireAgent { .. })),
        "must not retire degraded agent while native background work is Running"
    );
    assert!(settle_run.iter().any(|a| matches!(
        a,
        KernelAction::PublishRunningPresence {
            reason: PresencePublishReason::NativeWorkRunning
        }
    )));
    assert!(matches!(
        s4_run.phase,
        SessionPhase::Idle {
            warm_agent: Some(ref a),
            ..
        } if a.reuse_policy == lody_kernel::WarmAgentReusePolicy::RetireAfterTurn
    ));

    // Still ineligible for reuse if a new turn arrives while native work is active.
    let (_, next_actions) = step(
        s4_run.clone(),
        KernelEvent::SubmitInput {
            invocation: human_turn("t2", "hi"),
        },
    );
    assert!(next_actions.iter().any(|a| matches!(
        a,
        KernelAction::RetireAgent { agent_instance_id } if agent_instance_id == "a_quarantined"
    )));
    assert!(
        next_actions
            .iter()
            .any(|a| matches!(a, KernelAction::PrepareNewAgent { .. }))
    );
    assert!(
        !next_actions
            .iter()
            .any(|a| matches!(a, KernelAction::ReuseWarmAgent { .. }))
    );

    // Once native work finishes cleanly, the agent retires and completes the deferred work.
    let (s5_run, idle_actions) = step(
        s4_run,
        KernelEvent::AgentNativeActivityUpdated {
            generation: gen_run,
            activity: NativeSessionActivity::Idle,
        },
    );
    assert!(idle_actions.iter().any(|a| matches!(
        a,
        KernelAction::CompleteNativeBackgroundWork {
            turn_id,
            interrupted: false
        } if turn_id == "t1"
    )));
    assert!(idle_actions.iter().any(|a| matches!(
        a,
        KernelAction::RetireAgent { agent_instance_id } if agent_instance_id == "a_quarantined"
    )));
    assert!(matches!(
        s5_run.phase,
        SessionPhase::Idle {
            warm_agent: None,
            ..
        }
    ));
}

#[test]
fn stale_acp_retry_guards_and_non_detaching_turn_failure() {
    use KernelEvent::*;
    let generation = Generation(1);
    let invocation = human_turn("t1", "hi");
    let agent = agent_handle("a1");
    let mut state = SessionState::new("s", false, 0);
    step(&mut state, SubmitInput { invocation });
    step(&mut state, AgentPrepared { generation, agent });
    let running = |s: &SessionState| match &s.phase {
        SessionPhase::Running(r) => (
            r.can_retry_stale_acp_before_events(false),
            r.produced_visible_output,
        ),
        _ => panic!("expected running turn"),
    };
    assert_eq!(running(&state), (true, false));
    let mut single = state.clone();
    if let SessionPhase::Running(r) = &mut single.phase {
        r.single_submission_only = true;
    }
    assert!(!running(&single).0);

    let accepted = step(state.clone(), AgentPromptAccepted { generation }).0;
    assert_eq!(running(&accepted), (false, false));
    let invocation = human_turn("t2", "steer");
    let mut steered = step(state.clone(), RequestSteer { invocation }).0;
    let applied = SteerVerdictReceived {
        generation,
        outcome: SteerOutcome::Applied,
    };
    step(&mut steered, applied);
    assert!(!running(&steered).0);

    let code = "missing".into();
    let (_, actions) = step(&mut state, AgentTurnFailed { generation, code });
    assert!(
        !actions
            .iter()
            .any(|a| matches!(a, KernelAction::DetachAgentBackgroundCleanup { .. }))
    );
    step(&mut state, SettlingCompleted { generation });
    assert!(matches!(
        state.phase,
        SessionPhase::Idle {
            warm_agent: Some(_),
            ..
        }
    ));
}

#[test]
fn request_steer_preserves_running_adapter_and_mcp_digest_without_inbox_mismatch_trap() {
    let mut initial = human_turn("t_running", "work with mcp");
    initial.adapter_id = "cfg-custom-mcp".to_string();
    initial.mcp_selection_digest = "sha256-real-mounted-mcp".to_string();

    let mut agent = agent_handle("a_mcp");
    agent.adapter_id = "cfg-custom-mcp".to_string();
    agent.mcp_selection_digest = "sha256-real-mounted-mcp".to_string();

    let s0 = SessionState::new("s_steer_mcp", false, 0);
    let (s1, _) = step(
        s0,
        KernelEvent::SubmitInput {
            invocation: initial,
        },
    );
    let (s2, _) = step(
        s1,
        KernelEvent::AgentPrepared {
            generation: Generation(1),
            agent,
        },
    );

    // Caller passes default adapter/digest (runtime already validated MCP compatibility).
    let mut steer = human_turn("t_steer", "adjust direction");
    steer.adapter_id = "default".to_string();
    steer.mcp_selection_digest = "default".to_string();

    let (s3, steer_actions) = step(
        s2,
        KernelEvent::RequestSteer {
            invocation: steer.clone(),
        },
    );
    assert!(
        steer_actions.iter().any(|a| matches!(
            a,
            KernelAction::SendAgentSteer {
                generation: Generation(1),
                steer_turn_id,
                prompt_text,
            } if steer_turn_id == "t_steer" && prompt_text == "adjust direction"
        )),
        "RequestSteer must emit SendAgentSteer instead of trapping in inbox: {steer_actions:?}"
    );
    assert!(
        s3.inbox
            .entries
            .iter()
            .all(|e| e.invocation.turn_id != "t_steer"),
        "RequestSteer must not silently admit steer into kernel inbox before agent verdict"
    );

    // Applied preserves the running agent's real adapter_id and mcp_selection_digest.
    let (s_applied, _) = step(
        s3.clone(),
        KernelEvent::SteerVerdictReceived {
            generation: Generation(1),
            outcome: SteerOutcome::Applied,
        },
    );
    match &s_applied.phase {
        SessionPhase::Running(r) => {
            assert_eq!(r.invocation.turn_id, "t_steer");
            assert_eq!(r.invocation.adapter_id, "cfg-custom-mcp");
            assert_eq!(r.invocation.mcp_selection_digest, "sha256-real-mounted-mcp");
        }
        other => panic!("expected Running after applied steer, got {other:?}"),
    }

    // NotApplied requeues into inbox (used by actor.rs) with the running adapter/MCP digest intact.
    let (s_declined, _) = step(
        s3,
        KernelEvent::SteerVerdictReceived {
            generation: Generation(1),
            outcome: SteerOutcome::NotApplied,
        },
    );
    let queued = &s_declined
        .inbox
        .entries
        .iter()
        .find(|e| e.invocation.turn_id == "t_steer")
        .expect("declined steer must be requeued in kernel inbox")
        .invocation;
    assert_eq!(queued.turn_id, "t_steer");
    assert_eq!(queued.adapter_id, "cfg-custom-mcp");
    assert_eq!(queued.mcp_selection_digest, "sha256-real-mounted-mcp");
}
