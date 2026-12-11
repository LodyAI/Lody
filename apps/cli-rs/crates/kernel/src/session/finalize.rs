#![forbid(unsafe_code)]

use crate::types::TurnTerminalReason;
use serde::{Deserialize, Serialize};

/// Canonical terminal outcomes handled by the three-stage finalization pipeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnOutcome {
    Completed,
    Silent,
    Canceled,
    Failed,
    Interrupted,
}

impl From<&TurnTerminalReason> for TurnOutcome {
    fn from(reason: &TurnTerminalReason) -> Self {
        match reason {
            TurnTerminalReason::Completed => Self::Completed,
            TurnTerminalReason::SilentNoOutput => Self::Silent,
            TurnTerminalReason::Canceled => Self::Canceled,
            TurnTerminalReason::AgentFailed { .. } => Self::Failed,
            TurnTerminalReason::StartupInterruptedUnknown => Self::Interrupted,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FinalizationContext {
    pub has_visible_output: bool,
    pub prompt_started: bool,
    pub has_pending_permissions: bool,
    pub has_native_background_work: bool,
    pub has_worktree_or_project: bool,
    pub is_delegated_child: bool,
    pub is_encrypted_workspace: bool,
    pub cancel_outcome_already_persisted: bool,
}

/// Ordered stages of the declarative turn finalization pipeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FinalizationStage {
    EvaluateVisibleOutput,
    CancelPendingPermissions,
    PersistCancelOutcome,
    PersistFailedOutcome,
    RecordSilentFailure,
    RecoverInterruptedTurn,
    DrainAcpTurn,
    EndAcpState,
    CaptureTurnDiff,
    SyncGitState,
    SetIdle,
    ReleaseTurnSlot,
    AwaitNativeWorkSettlement,
    PublishCompletionNotification,
}

impl FinalizationStage {
    pub fn name(self) -> &'static str {
        match self {
            Self::EvaluateVisibleOutput => "evaluate_visible_output",
            Self::CancelPendingPermissions => "cancel_pending_permissions",
            Self::PersistCancelOutcome => "persist_cancel_outcome",
            Self::PersistFailedOutcome => "persist_failed_outcome",
            Self::RecordSilentFailure => "record_silent_failure",
            Self::RecoverInterruptedTurn => "recover_interrupted_turn",
            Self::DrainAcpTurn => "drain_acp_turn",
            Self::EndAcpState => "end_acp_state",
            Self::CaptureTurnDiff => "capture_turn_diff",
            Self::SyncGitState => "sync_git_state",
            Self::SetIdle => "set_idle",
            Self::ReleaseTurnSlot => "release_turn_slot",
            Self::AwaitNativeWorkSettlement => "await_native_work_settlement",
            Self::PublishCompletionNotification => "publish_completion_notification",
        }
    }
}

/// Tail stages jumped to when cancellation preempts normal finalization.
pub const CANCEL_TAIL: [FinalizationStage; 2] =
    [FinalizationStage::SyncGitState, FinalizationStage::SetIdle];

/// Purely plans the ordered finalization stages for any turn terminal outcome.
///
/// Preserves three core invariants:
/// 1. On cancellation, `PersistCancelOutcome` strictly precedes `EndAcpState`.
/// 2. On normal completion, `EvaluateVisibleOutput` strictly precedes `EndAcpState`.
/// 3. `ReleaseTurnSlot` strictly precedes `PublishCompletionNotification` (and any `AwaitNativeWorkSettlement`).
pub fn plan_finalization(outcome: TurnOutcome, ctx: FinalizationContext) -> Vec<FinalizationStage> {
    let effective_outcome = match outcome {
        TurnOutcome::Completed if !ctx.has_visible_output => TurnOutcome::Silent,
        other => other,
    };

    let mut stages = Vec::with_capacity(10);
    match effective_outcome {
        TurnOutcome::Completed => {
            stages.push(FinalizationStage::EvaluateVisibleOutput);
            if ctx.prompt_started {
                stages.push(FinalizationStage::EndAcpState);
            }
            if ctx.has_worktree_or_project {
                stages.push(FinalizationStage::CaptureTurnDiff);
                stages.push(FinalizationStage::SyncGitState);
            }
            stages.push(FinalizationStage::SetIdle);
            stages.push(FinalizationStage::ReleaseTurnSlot);
            if ctx.has_native_background_work {
                stages.push(FinalizationStage::AwaitNativeWorkSettlement);
            }
            stages.push(FinalizationStage::PublishCompletionNotification);
        }
        TurnOutcome::Silent => {
            stages.push(FinalizationStage::EvaluateVisibleOutput);
            stages.push(FinalizationStage::RecordSilentFailure);
            if ctx.prompt_started {
                stages.push(FinalizationStage::EndAcpState);
            }
            if ctx.has_worktree_or_project {
                stages.push(FinalizationStage::SyncGitState);
            }
            stages.push(FinalizationStage::SetIdle);
            stages.push(FinalizationStage::ReleaseTurnSlot);
            stages.push(FinalizationStage::PublishCompletionNotification);
        }
        TurnOutcome::Canceled => {
            if ctx.has_pending_permissions {
                stages.push(FinalizationStage::CancelPendingPermissions);
            }
            if !ctx.cancel_outcome_already_persisted {
                stages.push(FinalizationStage::PersistCancelOutcome);
            }
            if ctx.prompt_started {
                stages.push(FinalizationStage::DrainAcpTurn);
                stages.push(FinalizationStage::EndAcpState);
            }
            if ctx.has_worktree_or_project {
                stages.push(CANCEL_TAIL[0]);
            }
            stages.push(CANCEL_TAIL[1]);
            stages.push(FinalizationStage::ReleaseTurnSlot);
        }
        TurnOutcome::Failed => {
            if ctx.has_pending_permissions {
                stages.push(FinalizationStage::CancelPendingPermissions);
            }
            stages.push(FinalizationStage::PersistFailedOutcome);
            if ctx.prompt_started {
                stages.push(FinalizationStage::EndAcpState);
            }
            if ctx.has_worktree_or_project && ctx.prompt_started {
                stages.push(FinalizationStage::CaptureTurnDiff);
            }
            if ctx.has_worktree_or_project {
                stages.push(FinalizationStage::SyncGitState);
            }
            stages.push(FinalizationStage::SetIdle);
            stages.push(FinalizationStage::ReleaseTurnSlot);
            stages.push(FinalizationStage::PublishCompletionNotification);
        }
        TurnOutcome::Interrupted => {
            stages.push(FinalizationStage::RecoverInterruptedTurn);
            if ctx.prompt_started {
                stages.push(FinalizationStage::EndAcpState);
            }
            stages.push(FinalizationStage::SetIdle);
            stages.push(FinalizationStage::ReleaseTurnSlot);
            if ctx.is_delegated_child || ctx.has_native_background_work {
                stages.push(FinalizationStage::PublishCompletionNotification);
            }
        }
    }
    stages
}
