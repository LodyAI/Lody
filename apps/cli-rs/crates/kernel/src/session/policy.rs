#![forbid(unsafe_code)]

use crate::session::phase::SessionPhase;
use crate::types::{FrozenTurnInvocation, MAX_STALE_ACP_RETRIES_PER_TURN, TurnSourceKind};

/// Default permission wait timeout (`None` = wait until user responds or provider `autoResolveAt` expires).
pub const DEFAULT_PERMISSION_TIMEOUT_MS: Option<u64> = None;

/// Default ACP cancel-drain grace period before forcing agent termination (5 seconds).
pub const DEFAULT_CANCEL_DRAIN_TIMEOUT_MS: u64 = 5_000;

/// Computes effective permission wait duration in milliseconds, bounding the wait
/// only when a local override and/or provider `autoResolveAt` deadline is set.
pub fn effective_permission_timeout_ms(
    default_timeout_ms: Option<u64>,
    auto_resolve_at_ms: Option<u64>,
    now_ms: u64,
) -> Option<u64> {
    match (default_timeout_ms, auto_resolve_at_ms) {
        (Some(default_ms), Some(auto_at)) => Some(default_ms.min(auto_at.saturating_sub(now_ms))),
        (Some(default_ms), None) => Some(default_ms),
        (None, Some(auto_at)) => Some(auto_at.saturating_sub(now_ms)),
        (None, None) => None,
    }
}

/// Stale-ACP pre-event retry policy.
///
/// Retrying once on an unexpected pre-event disconnect is strictly limited to
/// normal plaintext turns before any events are observed, excluding encrypted
/// workspaces, inbox-sourced turns, delegated receipt batches, and cancelling turns.
pub fn allows_stale_acp_pre_event_retry(
    source: TurnSourceKind,
    workspace_encrypted: bool,
    from_inbox: bool,
    any_events_observed: bool,
    retries_used: u8,
    cancelling: bool,
) -> bool {
    !cancelling
        && !any_events_observed
        && retries_used < MAX_STALE_ACP_RETRIES_PER_TURN
        && source.allows_stale_acp_pre_event_retry(workspace_encrypted, from_inbox)
}

/// Evaluates whether an incoming steer invocation can be forwarded to the running turn.
pub fn can_accept_steer(
    phase: &SessionPhase,
    invocation: &FrozenTurnInvocation,
    workspace_encrypted: bool,
) -> Result<(), &'static str> {
    if workspace_encrypted && !invocation.signed_intent_verified {
        return Err("unsigned_encrypted_input");
    }
    let SessionPhase::Running(running) = phase else {
        return Err("session_not_running");
    };
    if running.cancelling {
        return Err("session_cancelling");
    }
    if !matches!(running.steer_flight, crate::turn::SteerFlightState::None) {
        return Err("steer_already_in_flight");
    }
    Ok(())
}

/// Local facts for one descendant after containment archive has committed.
#[derive(Clone, Copy)]
pub struct ArchiveDescendant {
    /// Only archived members are transparent to settlement.
    pub hidden: bool,
    pub busy: bool,
    pub open_pr: bool,
    pub snoozed_until: Option<i64>,
    pub settled_at: Option<i64>,
    pub activity_at: i64,
}

/// Only a successful settle allows traversal below a newly completed row.
#[derive(Debug, Eq, PartialEq)]
pub enum ArchiveStep {
    Prune,
    Descend,
    Settle(i64),
}

impl ArchiveDescendant {
    /// Fold physical activity into the owning Status row, retaining its completion time.
    pub fn with_tab(mut self, tab: Self) -> Self {
        if !tab.hidden {
            self.busy |= tab.busy;
            self.open_pr |= tab.open_pr;
            self.activity_at = self.activity_at.max(tab.activity_at);
            self.snoozed_until = self.snoozed_until.max(tab.snoozed_until);
        }
        self
    }

    /// Match Status tiering, including the return to Focus at snooze expiry.
    pub fn step(self, now_ms: i64) -> ArchiveStep {
        if self.hidden {
            ArchiveStep::Descend
        } else if self.busy || self.open_pr || self.snoozed_until.is_some_and(|at| at > now_ms) {
            ArchiveStep::Prune
        } else if self
            .settled_at
            .is_some_and(|at| at > 0 && at >= self.activity_at.max(self.snoozed_until.unwrap_or(0)))
        {
            ArchiveStep::Descend
        } else {
            ArchiveStep::Settle(now_ms.max(self.activity_at))
        }
    }
}
