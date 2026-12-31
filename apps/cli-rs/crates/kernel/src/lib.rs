#![forbid(unsafe_code)]

pub mod automation;
pub mod delivery;
pub mod error;
pub mod inbox;
pub mod pr_poller;
pub mod schedule;
pub mod session;
pub mod turn;
pub mod types;

pub use automation::{
    AUTOMATION_ACTION_MAX_ATTEMPTS, AUTOMATION_BASE_ERROR_BACKOFF_MS,
    AUTOMATION_MAX_CONSECUTIVE_ERRORS, AUTOMATION_MAX_ERROR_BACKOFF_MS,
    AUTOMATION_RECONCILE_CAP_MS, ContinuationGateDecision, ManagedRunExitOutcome,
    ManagedRunFormattedResult, ManagedRunSummaryInput, TargetSessionGate, WaitCheckInput,
    WaitTransitionDecision, automation_identity, compute_automation_error_backoff_ms,
    decide_continuation_gate, decide_wait_transition, evaluate_capacity_observation,
    format_managed_run_summary, next_supervisor_wake_deadline_ms, parse_github_pr_url,
    parse_pull_request_url, pull_request_checkpoint_id, workflow_checkpoint_id,
};
pub use delivery::{
    AutoDeliverOptions, DELIVERY_EVENT_SOURCE, DELIVERY_EVENT_TYPE,
    DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON, DecideDeliveryInput, DeliveryDecision,
    DeliveryGuardNoReason, DeliveryGuardOutcome, DeliveryGuardUnknownReason, DeliveryLastStep,
    DeliveryPrAttempts, DeliveryProgress, DeliveryState, DeliveryStatus, DeliveryStepDecision,
    DeliveryStepKind, PrCheckStatus, PrMergeability, PrProvider, PrStatus,
    PullRequestMergeQueueFailure, PullRequestSnapshot, StepOutcome, UnreportedCi,
    build_delivery_request_prompt, build_delivery_step_event_id, decide_delivery,
    delivery_checkpoint_id, delivery_step_current, is_delivery_step_allowed_by_options,
    is_session_busy_block_reason, is_transient_delivery_block_reason, reconcile_selected_pr_urls,
    rollback_delivery_step_attempts,
};
pub use error::KernelError;
pub use inbox::{InboxAdmitOutcome, InboxEntry, InboxState};
pub use pr_poller::{
    PR_POLLER_BASE_COOLDOWN_MS, PR_POLLER_DEFAULT_CAPACITY, PR_POLLER_DEFAULT_REFILL_PER_SEC,
    PR_POLLER_MAX_COOLDOWN_MS, PollTargetCandidate, RepoCooldownState, TokenBucketConfig,
    TokenBucketState, TokenConsumeOutcome, record_repo_failure, select_due_targets_fairly,
    target_due_at_ms, try_consume_scope_token,
};
pub use schedule::{
    DerivedScheduleRunIds, KernelMisfirePolicy, KernelOverlapPolicy, KernelScheduleDestination,
    KernelScheduleTrigger, MisfireDisposition, PlannedSlotOutcome, SCHEDULE_MAX_DATE_MS,
    SCHEDULE_MIN_INTERVAL_MS, SCHEDULE_MISFIRE_GRACE_MS, SCHEDULE_RETRY_DELAYS_MS,
    ScheduleRetryInput, ScheduleRetryVerdict, ScheduleSlotEvaluation, SlotPlanningContext,
    canonical_schedule_json, decide_planned_slot_outcome, decide_schedule_retry,
    evaluate_schedule_slot, latest_schedule_slot, manual_schedule_run_key, next_schedule_slot,
    parse_rfc3339_millis, schedule_digest, schedule_own_session_id, schedule_run_ids,
    schedule_run_key, schedule_uuid_v8, sha256_hex_bytes, validate_iana_time_zone,
    validate_trigger,
};
pub use session::{
    AcpOutputObservation, CANCEL_TAIL, DEFAULT_CANCEL_DRAIN_TIMEOUT_MS,
    DEFAULT_PERMISSION_TIMEOUT_MS, FinalizationContext, FinalizationStage,
    INTERRUPTED_TURN_CONTINUATION_ID_PREFIX, INTERRUPTED_TURN_CONTINUATION_TEXT, KernelAction,
    KernelEvent, QueuePromotionAllocator, SessionLiveSnapshot, SessionPhase, SessionState,
    StartupProcessingRecoveryAction, StartupProcessingRecoveryInput, TurnOutcome,
    allows_stale_acp_pre_event_retry, can_accept_steer, cancel_id_to_marker,
    canonical_cancel_marker, deterministic_delegation_receipt_batch_id,
    deterministic_delegation_receipt_id, effective_permission_timeout_ms, is_visible_acp_update,
    plan_delegated_receipt, plan_finalization, plan_startup_processing_recovery, step,
    turn_id_matches_target,
};
pub use turn::{
    BufferedTurnOutput, ChildDelegationState, ChildRejectReason, PendingPermissionRequest,
    RunningTurnState, SteerFlightState,
};
pub use types::{
    DelegatedReceipt, FailureClassification, FrozenTurnInvocation, Generation,
    LATE_STREAM_ACTIVITY_TTL_MS, MAX_BATCHED_RECEIPTS_PER_WAKE, MAX_CHILD_DELEGATION_DEPTH,
    MAX_STALE_ACP_RETRIES_PER_TURN, NativeSessionActivity, PresencePublishReason, RetainedTurn,
    SteerOutcome, SubmissionFence, TurnSourceKind, TurnTerminalReason, WarmAgentHandle,
    WarmAgentReusePolicy, classify_turn_failure,
};
