//! Recovery of one frozen input after an offer. The host owns durability,
//! identity checks, per-sender serialization, deadlines and I/O.

use alloc::sync::Arc;

use lody_app_protocol::next::{Receipt, SendMode, Submit};

/// A single use recovery attempt. The host scopes completions to their original
/// owner and generation. A timeout must settle the attempt like any other reply.
#[must_use]
pub struct Attempt {
    owner: Arc<()>,
    remaining: u8,
}

/// A lookup ticket cannot be used as a retry completion.
#[must_use]
pub struct Retry(Attempt);

/// Facts returned by the trusted recovery owner at the dispatch boundary.
pub enum Lookup<'a> {
    /// Includes inconclusive reads and channels with no replay guarantees.
    Observed(Receipt),
    /// No receipt was observed. The owner revalidated the stored original, caller,
    /// write grant, target, cancellation fence and retention. The recipient
    /// atomically deduplicates identity and content with the write, even for a
    /// late original. Only pass the revalidated immutable record here.
    UnobservedAtomic(&'a Submit),
}

/// The only retryable action is acceptance of the unchanged original.
#[must_use]
pub enum Recovery<'a> {
    /// No write. An unknown outcome stays visible to the caller.
    ReconcileOnly,
    /// Submit under the same owner fence before releasing the dispatch slot.
    RetryAcceptance {
        /// The frozen input, including its ID, scope and target.
        input: &'a Submit,
        /// Return this token with the result or timeout.
        attempt: Retry,
    },
}

#[derive(PartialEq, Eq)]
enum Phase {
    Idle,
    Checking,
    Offering,
    Abandoned,
}

/// Sender-side state for one already offered input in one authorized scope.
/// A local abandonment and evidence of remote handoff can coexist.
pub struct Delivery {
    // Late completions cannot reach a replacement owner, even after reopening
    // the same input with the same budget. Tickets retain no message content.
    owner: Arc<()>,
    original: Submit,
    receipt: Receipt,
    remaining: u8,
    phase: Phase,
}

/// Monotonic lattice for delivery receipts.
///
/// `Abandoned` is a local fence handled explicitly by callers: `Delivery`
/// tracks abandonment separately in `Phase::Abandoned` so late remote evidence
/// can still advance the receipt, while single-slot ledgers decide when
/// `Abandoned` may be entered and treat it as terminal.
pub fn advance_receipt(current: Receipt, candidate: Receipt) -> Receipt {
    if current == Receipt::Abandoned || candidate == Receipt::Abandoned {
        return current;
    }
    match (current, candidate) {
        (Receipt::Unknown, _)
        | (
            Receipt::Accepted,
            Receipt::SavedInOrder | Receipt::Taken | Receipt::Rejected,
        )
        | (Receipt::SavedInOrder, Receipt::Taken) => candidate,
        _ => current,
    }
}

fn can_retry_acceptance(mode: &SendMode) -> bool {
    match mode {
        SendMode::Send {} => true,
        // Queue, steer, and interrupt-and-send require explicit reconciliation;
        // never replay them blindly after an unconfirmed outcome.
        SendMode::Queue {} | SendMode::Steer { .. } | SendMode::InterruptAndSend { .. } => false,
    }
}

impl Delivery {
    /// Start with no delivery evidence. The owner supplies the remaining
    /// attempt budget, preserving it across reconnections and owner changes.
    pub fn offered(original: Submit, recovery_limit: u8) -> Self {
        Self {
            owner: Arc::new(()),
            original,
            receipt: Receipt::Unknown,
            remaining: recovery_limit,
            phase: Phase::Idle,
        }
    }

    /// Original record for a read-only receipt query. Send only its lookup key.
    pub fn lookup(&self) -> &Submit {
        &self.original
    }

    /// Strongest evidence for the original operation, including late evidence.
    pub fn receipt(&self) -> Receipt {
        self.receipt
    }

    /// Local redelivery has been durably fenced and old jobs isolated.
    pub fn abandoned(&self) -> bool {
        self.phase == Phase::Abandoned
    }

    /// Ordering only applies to dependent successors on the same ordered path.
    /// Each successor still needs its own grant and admission checks.
    pub fn order_released(&self) -> bool {
        self.abandoned()
            || matches!(
                self.receipt,
                Receipt::SavedInOrder | Receipt::Taken | Receipt::Rejected
            )
    }

    /// Merge authoritative facts about the original without dispatching.
    /// Abandonment requires a committed local fence. Rejection is terminal.
    pub fn observe(&mut self, input: &Submit, receipt: Receipt) {
        if input == &self.original {
            self.record(receipt);
        }
    }

    fn record(&mut self, receipt: Receipt) {
        if receipt == Receipt::Abandoned {
            if !self.order_released() {
                self.phase = Phase::Abandoned;
            }
        } else {
            self.receipt = advance_receipt(self.receipt, receipt);
        }
    }

    /// Reserve one bounded recovery lookup. Concurrent triggers coalesce.
    pub fn begin_recovery(&mut self) -> Option<Attempt> {
        // A local acceptance alone is not durable, ordered handoff. Its
        // receipt can still advance even though replay is no longer eligible.
        if self.phase != Phase::Idle || self.order_released() {
            return None;
        }
        self.remaining = self.remaining.checked_sub(1)?;
        self.phase = Phase::Checking;
        Some(Attempt {
            owner: Arc::clone(&self.owner),
            remaining: self.remaining,
        })
    }

    /// Complete the recovery read. The proof expires with this decision.
    pub fn after_lookup(&mut self, attempt: Attempt, result: Lookup<'_>) -> Recovery<'_> {
        if !Arc::ptr_eq(&self.owner, &attempt.owner) {
            return Recovery::ReconcileOnly;
        }
        if self.phase != Phase::Checking || attempt.remaining != self.remaining {
            if let Lookup::Observed(receipt) = result {
                self.record(receipt);
            }
            return Recovery::ReconcileOnly;
        }
        self.phase = Phase::Idle;
        match result {
            Lookup::Observed(receipt) => self.record(receipt),
            Lookup::UnobservedAtomic(original)
                if self.receipt == Receipt::Unknown
                    && can_retry_acceptance(&self.original.mode)
                    && original == &self.original =>
            {
                self.phase = Phase::Offering;
                return Recovery::RetryAcceptance {
                    input: &self.original,
                    attempt: Retry(attempt),
                };
            }
            Lookup::UnobservedAtomic(_) => {}
        }
        Recovery::ReconcileOnly
    }

    /// Late evidence still belongs to the original, but cannot clear a newer
    /// attempt. Timeout reports unknown.
    pub fn finish_retry(&mut self, Retry(attempt): Retry, outcome: Receipt) {
        if !Arc::ptr_eq(&self.owner, &attempt.owner) {
            return;
        }
        if self.phase == Phase::Offering && attempt.remaining == self.remaining {
            self.phase = Phase::Idle;
        }
        self.record(outcome);
    }

    /// Invalidate pending local work without claiming saved abandonment or
    /// releasing sender order. A future attempt requires a fresh lookup.
    pub fn cancel_recovery(&mut self) {
        if !self.abandoned() {
            self.phase = Phase::Idle;
        }
    }
}

#[cfg(test)]
mod tests;
