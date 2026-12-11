#![forbid(unsafe_code)]

use crate::session::finalize::TurnOutcome;
use crate::types::DelegatedReceipt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const INTERRUPTED_TURN_CONTINUATION_ID_PREFIX: &str = "lody-continue-";
pub const INTERRUPTED_TURN_CONTINUATION_TEXT: &str = "continue";

/// Monotonic allocator for promoted queued user turn IDs that prevents
/// collisions when multiple queued messages are promoted within the same millisecond.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct QueuePromotionAllocator {
    last_ms: u64,
    same_ms_seq: u64,
}

impl QueuePromotionAllocator {
    pub fn next_turn_id(&mut self, now_ms: u64) -> String {
        if now_ms == self.last_ms {
            self.same_ms_seq += 1;
            format!("queued-{now_ms}-{}", self.same_ms_seq)
        } else {
            self.last_ms = now_ms;
            self.same_ms_seq = 0;
            format!("queued-{now_ms}")
        }
    }
}

/// Deterministic turn/receipt identifier keyed by `(requesterSessionId, operationId)`
/// so process restarts never regenerate colliding sequence IDs.
pub fn deterministic_delegation_receipt_id(
    requester_session_id: &str,
    operation_id: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(requester_session_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(operation_id.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("delegation-receipt-{}", &digest[..24])
}

/// Deterministic turn identifier for a coalesced batch of delegation receipts.
pub fn deterministic_delegation_receipt_batch_id(
    requester_session_id: &str,
    operation_ids: &[&str],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(requester_session_id.as_bytes());
    for op in operation_ids {
        hasher.update(b"\0");
        hasher.update(op.as_bytes());
    }
    let digest = hex::encode(hasher.finalize());
    format!("delegation-batch-{}", &digest[..24])
}

/// Plans whether a delegated child turn should send a receipt back to its parent.
/// Manual Stop (`TurnOutcome::Canceled`) never sends a receipt to the parent.
pub fn plan_delegated_receipt(
    _requester_session_id: &str,
    operation_id: &str,
    child_session_id: &str,
    outcome: TurnOutcome,
    summary_preview: &str,
) -> Option<DelegatedReceipt> {
    if matches!(outcome, TurnOutcome::Canceled) {
        return None;
    }
    Some(DelegatedReceipt {
        operation_id: operation_id.to_string(),
        child_session_id: child_session_id.to_string(),
        summary_preview: summary_preview.to_string(),
        succeeded: matches!(outcome, TurnOutcome::Completed),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartupProcessingRecoveryInput {
    pub turn_id: String,
    pub workspace_encrypted: bool,
    pub is_archived: bool,
    pub has_newer_turn: bool,
    pub has_queued_input: bool,
    pub continuation_already_exists: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartupProcessingRecoveryAction {
    EncryptedMarkFailedAndClearProcessing {
        turn_id: String,
        notice_id: String,
        reason_code: &'static str,
        message: String,
    },
    PlaintextSettleStoppedAndClearProcessing {
        turn_id: String,
        continuation_turn_id: Option<String>,
    },
}

/// Plans recovery for a user turn left in `processing` state after a daemon crash.
pub fn plan_startup_processing_recovery(
    input: &StartupProcessingRecoveryInput,
) -> StartupProcessingRecoveryAction {
    if input.workspace_encrypted {
        return StartupProcessingRecoveryAction::EncryptedMarkFailedAndClearProcessing {
            turn_id: input.turn_id.clone(),
            notice_id: format!("e2ee-interrupted:{}", input.turn_id),
            reason_code: "session_interrupted",
            message: "The turn was interrupted when the daemon stopped before completion. Send your message again to continue.".to_string(),
        };
    }

    let can_continue = !input.is_archived
        && !input
            .turn_id
            .starts_with(INTERRUPTED_TURN_CONTINUATION_ID_PREFIX)
        && !input.has_newer_turn
        && !input.has_queued_input
        && !input.continuation_already_exists;

    StartupProcessingRecoveryAction::PlaintextSettleStoppedAndClearProcessing {
        turn_id: input.turn_id.clone(),
        continuation_turn_id: can_continue
            .then(|| format!("{INTERRUPTED_TURN_CONTINUATION_ID_PREFIX}{}", input.turn_id)),
    }
}
