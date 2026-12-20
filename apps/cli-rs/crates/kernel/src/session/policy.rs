#![forbid(unsafe_code)]

use crate::session::phase::SessionPhase;
use crate::types::{FrozenTurnInvocation, MAX_STALE_ACP_RETRIES_PER_TURN, TurnSourceKind};

/// Default permission wait timeout (20 minutes, matching TS `PERMISSION_REQUEST_TIMEOUT_MS`).
pub const DEFAULT_PERMISSION_TIMEOUT_MS: u64 = 20 * 60 * 1000;

/// Default ACP cancel-drain grace period before forcing agent termination (5 seconds).
pub const DEFAULT_CANCEL_DRAIN_TIMEOUT_MS: u64 = 5_000;

/// Computes effective permission wait duration in milliseconds, shortening the
/// default budget when the provider specifies an earlier `autoResolveAt` deadline.
pub fn effective_permission_timeout_ms(
    default_timeout_ms: u64,
    auto_resolve_at_ms: Option<u64>,
    now_ms: u64,
) -> u64 {
    match auto_resolve_at_ms {
        Some(auto_at) => default_timeout_ms.min(auto_at.saturating_sub(now_ms)),
        None => default_timeout_ms,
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
