//! Single exhaustive mapping from `lody_ports::PortError` metadata to
//! canonical `lody_app_protocol::next::Error`, shared by app-server adapters.

use crate::next::Error;
use lody_ports::{ErrorCode, ErrorDisposition, PortError};
use std::error::Error as StdError;

const MAX_CAUSE_DEPTH: usize = 8;
const MAX_CAUSE_CHARS: usize = 512;

/// Distinguishes read-only vs mutating operations when mapping ambiguous errors.
///
/// Mutating operations map `Timeout`, `Internal`, and `UpstreamUnavailable` to
/// non-retryable [`Error::Unconfirmed`] to prevent duplicate execution.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpAccess {
    Read,
    Write,
}

/// Domain-specific mapping for `NotFound` and `Conflict` codes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DomainConflictPolicy {
    /// `NotFound` -> `Error::NotFound`, `Conflict` -> `Error::Stale`.
    Default,
    /// Missing or conflicted target indicates a stale client view.
    StaleOnNotFound,
    /// Queue edit start: lock `Conflict` -> `Error::Busy`, `NotFound` -> `Error::Stale`.
    EditStart,
    /// Project lookup isolation: hide inactive/missing workspaces as `Error::Unauthorized`.
    HideNotFoundAsUnauthorized,
}

fn push_sanitized_segment(out: &mut String, text: &str, remaining: usize) {
    for ch in text.chars().take(remaining) {
        out.push(if ch.is_control() { ' ' } else { ch });
    }
}

/// Formats the bounded, control-char-sanitized `std::error::Error::source()` chain.
/// Deliberately excludes raw `PortError::message` payloads to avoid leaking user text or secrets.
pub fn format_cause_chain(err: &PortError) -> String {
    let mut out = String::new();
    let mut current = err.source();
    let mut depth = 0usize;
    while let Some(source) = current {
        if depth >= MAX_CAUSE_DEPTH || out.len() >= MAX_CAUSE_CHARS {
            if out.len() < MAX_CAUSE_CHARS {
                out.push_str(" ...");
            }
            break;
        }
        if depth > 0 {
            out.push_str(" -> ");
        }
        let remaining = MAX_CAUSE_CHARS.saturating_sub(out.len());
        push_sanitized_segment(&mut out, &source.to_string(), remaining);
        current = source.source();
        depth += 1;
    }
    out
}

/// Single exhaustive `PortError` -> [`Error`] mapper with zero wildcard (`_ =>`) arms.
pub fn map_port_error_code(
    code: ErrorCode,
    disposition: ErrorDisposition,
    access: OpAccess,
    policy: DomainConflictPolicy,
) -> Error {
    match code {
        ErrorCode::InvalidInput
        | ErrorCode::PathInvalid
        | ErrorCode::SessionParentCycle
        | ErrorCode::SessionAmbiguous => Error::InvalidRequest,
        ErrorCode::Unauthorized
        | ErrorCode::AuthExpired
        | ErrorCode::Forbidden
        | ErrorCode::EntitlementReadOnly
        | ErrorCode::E2eeDeviceRevoked
        | ErrorCode::E2eeMemberRemoved
        | ErrorCode::E2eeNotEncrypted
        | ErrorCode::PeerDenied => Error::Unauthorized,
        ErrorCode::MachineIdMismatch
        | ErrorCode::SessionArchived
        | ErrorCode::TerminalLimitExceeded
        | ErrorCode::E2eeUpgradeRequired
        | ErrorCode::E2eeMachineBindingConflict
        | ErrorCode::E2eeMachineIdentityLost
        | ErrorCode::RoostIdentityConflict
        | ErrorCode::RoostPatchConflict => Error::Stale,
        ErrorCode::Conflict => match policy {
            DomainConflictPolicy::EditStart => Error::Busy,
            DomainConflictPolicy::Default
            | DomainConflictPolicy::StaleOnNotFound
            | DomainConflictPolicy::HideNotFoundAsUnauthorized => Error::Stale,
        },
        ErrorCode::NotFound
        | ErrorCode::SessionNotFound
        | ErrorCode::TerminalNotFound
        | ErrorCode::SessionDeleted
        | ErrorCode::E2eeMissingBinding
        | ErrorCode::E2eeNotPinned
        | ErrorCode::E2eeCustodyNotInitialized
        | ErrorCode::E2eeCustodyEmpty => match policy {
            DomainConflictPolicy::Default => Error::NotFound,
            DomainConflictPolicy::StaleOnNotFound | DomainConflictPolicy::EditStart => Error::Stale,
            DomainConflictPolicy::HideNotFoundAsUnauthorized => Error::Unauthorized,
        },
        ErrorCode::CapabilityUnavailable | ErrorCode::WorkdirUnavailable => Error::Unsupported,
        ErrorCode::E2eeNotOpen
        | ErrorCode::E2eeWorkspaceLocked
        | ErrorCode::E2eeRpcClosed
        | ErrorCode::SessionActorClosed => Error::Closed,
        ErrorCode::HistoryBudgetExceeded => Error::BudgetTooSmall,
        ErrorCode::RoostCatchingUp => match access {
            OpAccess::Read => Error::CatchingUp,
            OpAccess::Write => Error::Unconfirmed,
        },
        ErrorCode::Timeout | ErrorCode::UpstreamUnavailable | ErrorCode::RpcUnavailable => {
            match access {
                OpAccess::Read if disposition.is_retryable() => Error::Busy,
                OpAccess::Read => Error::Internal,
                OpAccess::Write => Error::Unconfirmed,
            }
        }
        ErrorCode::RpcPreSendTimeout
        | ErrorCode::MachineUnavailable
        | ErrorCode::MachineOffline
        | ErrorCode::RateLimited
        | ErrorCode::MachineSigningUnavailable
        | ErrorCode::E2eeLocalAgentPending
        | ErrorCode::E2eePeerMissing => Error::Busy,
        ErrorCode::Internal => match access {
            OpAccess::Read => Error::Internal,
            OpAccess::Write => Error::Unconfirmed,
        },
    }
}

/// Structured, secret-free diagnostic projection of a mapped [`PortError`].
#[derive(Clone, Debug)]
pub struct MappedPortError {
    pub error: Error,
    pub port_code: &'static str,
    pub disposition: ErrorDisposition,
    pub retry_after_ms: Option<u64>,
    pub cause_chain: String,
    pub deferred: bool,
}

/// Maps a [`PortError`] and builds its safe structured diagnostic record.
pub fn map_port_error(
    e: &PortError,
    access: OpAccess,
    policy: DomainConflictPolicy,
) -> MappedPortError {
    let (code, disposition, retry_after_ms) = (e.code(), e.disposition(), e.retry_after_ms());
    let error = map_port_error_code(code, disposition, access, policy);
    MappedPortError {
        error,
        port_code: code.as_str(),
        disposition,
        retry_after_ms,
        cause_chain: format_cause_chain(e),
        deferred: matches!(error, Error::Busy | Error::CatchingUp),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::PortErrorKind;
    use std::io;

    #[test]
    fn exhaustive_mapping_distinguishes_read_write_and_conflict() {
        for &code in ErrorCode::ALL {
            let disp = code.default_disposition();
            let r = map_port_error_code(code, disp, OpAccess::Read, DomainConflictPolicy::Default);
            let w = map_port_error_code(code, disp, OpAccess::Write, DomainConflictPolicy::Default);
            match code {
                ErrorCode::Conflict => {
                    assert_eq!(r, Error::Stale);
                    assert_eq!(w, Error::Stale);
                    assert!(!r.is_retryable());
                    assert_eq!(
                        map_port_error_code(
                            code,
                            disp,
                            OpAccess::Write,
                            DomainConflictPolicy::EditStart
                        ),
                        Error::Busy
                    );
                }
                ErrorCode::NotFound
                | ErrorCode::SessionNotFound
                | ErrorCode::TerminalNotFound
                | ErrorCode::SessionDeleted => {
                    assert_eq!(r, Error::NotFound);
                    assert_eq!(w, Error::NotFound);
                    assert_eq!(
                        map_port_error_code(
                            code,
                            disp,
                            OpAccess::Read,
                            DomainConflictPolicy::StaleOnNotFound
                        ),
                        Error::Stale
                    );
                    assert_eq!(
                        map_port_error_code(
                            code,
                            disp,
                            OpAccess::Read,
                            DomainConflictPolicy::HideNotFoundAsUnauthorized
                        ),
                        Error::Unauthorized
                    );
                }
                ErrorCode::Unauthorized
                | ErrorCode::AuthExpired
                | ErrorCode::Forbidden
                | ErrorCode::EntitlementReadOnly
                | ErrorCode::E2eeDeviceRevoked
                | ErrorCode::E2eeMemberRemoved => {
                    assert_eq!(r, Error::Unauthorized);
                    assert_eq!(w, Error::Unauthorized);
                }
                ErrorCode::Timeout | ErrorCode::UpstreamUnavailable | ErrorCode::RpcUnavailable => {
                    assert_eq!(r, Error::Busy);
                    assert_eq!(w, Error::Unconfirmed);
                    assert!(!w.is_retryable());
                }
                ErrorCode::Internal => {
                    assert_eq!(r, Error::Internal);
                    assert_ne!(r, Error::Unconfirmed);
                    assert!(!r.is_retryable());
                    assert_eq!(w, Error::Unconfirmed);
                    assert!(!w.is_retryable());
                }
                ErrorCode::RoostCatchingUp => {
                    assert_eq!(r, Error::CatchingUp);
                    assert!(r.is_retryable());
                    assert_eq!(w, Error::Unconfirmed);
                    assert!(!w.is_retryable());
                }
                ErrorCode::HistoryBudgetExceeded => {
                    assert_eq!(r, Error::BudgetTooSmall);
                }
                _ => {}
            }
        }
    }

    #[test]
    fn cause_chain_sanitizes_control_chars_and_excludes_port_message() {
        let io_err = io::Error::new(io::ErrorKind::TimedOut, "line1\nline2\tsecret=ok");
        let port_err =
            PortError::from_source(PortErrorKind::Timeout, "TOP_SECRET_USER_BODY", io_err);
        let chain = format_cause_chain(&port_err);
        assert!(chain.contains("line1 line2 secret=ok"));
        assert!(!chain.contains('\n'));
        assert!(!chain.contains("TOP_SECRET_USER_BODY"));
    }
}
