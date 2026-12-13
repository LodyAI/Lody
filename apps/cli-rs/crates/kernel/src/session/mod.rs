#![forbid(unsafe_code)]

pub mod dispatch;
pub mod finalize;
pub mod output;
pub mod phase;
pub mod policy;

pub use dispatch::{
    INTERRUPTED_TURN_CONTINUATION_ID_PREFIX, INTERRUPTED_TURN_CONTINUATION_TEXT,
    QueuePromotionAllocator, StartupProcessingRecoveryAction, StartupProcessingRecoveryInput,
    deterministic_delegation_receipt_batch_id, deterministic_delegation_receipt_id,
    plan_delegated_receipt, plan_startup_processing_recovery,
};
pub use finalize::{
    CANCEL_TAIL, FinalizationContext, FinalizationStage, TurnOutcome, plan_finalization,
};
pub use output::{AcpOutputObservation, is_visible_acp_update};
pub use phase::{
    KernelAction, KernelEvent, SessionLiveSnapshot, SessionPhase, SessionState,
    cancel_id_to_marker, canonical_cancel_marker, step, turn_id_matches_target,
};
pub use policy::{
    DEFAULT_CANCEL_DRAIN_TIMEOUT_MS, DEFAULT_PERMISSION_TIMEOUT_MS,
    allows_stale_acp_pre_event_retry, can_accept_steer, effective_permission_timeout_ms,
};
