use lody_ports::{PortError, PortErrorKind};
use loro_repo_client::ClientError;
use loro_repo_client::loro_repo_types::{AtRestErrorKind, RepoError, RoostErrorKind};

fn is_streams_http_403_protocol_msg(msg: &str) -> bool {
    msg.contains("rejected the write") || msg.contains("write denied")
}

/// The engine reports a dropped network, a timeout, a busy gateway and a token it is about to
/// replace as plain protocol errors. Callers retry only what is marked retryable, so without this
/// an Agent waiting for a message would give up while the network is away.
fn is_transient_streams_msg(msg: &str) -> bool {
    msg.starts_with("durable streams transient error")
        || msg == "durable streams rejected the bearer token"
}

/// Returns `true` when `loro-repo-engine` surfaces a Durable Streams HTTP 403 Forbidden
/// failure as `RepoError::Protocol` (`streams_backend.rs:226`, `remote_status.rs:621`).
pub(crate) fn is_streams_http_403_client_err(err: &ClientError) -> bool {
    matches!(
        err,
        ClientError::Rpc(RepoError::Protocol(msg)) if is_streams_http_403_protocol_msg(msg)
    )
}

/// Maps a [`loro_repo_client::ClientError`] into a domain [`PortError`].
pub(crate) fn map_client_err(err: ClientError) -> PortError {
    match err {
        ClientError::Closed => PortError::new(PortErrorKind::Unavailable, "repo client closed"),
        ClientError::Rejected(msg) => PortError::new(PortErrorKind::Unavailable, msg),
        ClientError::Indeterminate(msg) => PortError::new(PortErrorKind::Unavailable, msg),
        ClientError::Rpc(repo_err) => map_repo_err(repo_err),
    }
}

fn map_repo_err(err: RepoError) -> PortError {
    match err {
        RepoError::RoomNotFound(room) => {
            PortError::new(PortErrorKind::NotFound, format!("room not found: {room:?}"))
        }
        RepoError::EncryptionPolicyMismatch(msg)
        | RepoError::CryptoAuthFailed(msg)
        | RepoError::ProtectionBlocked { message: msg, .. } => {
            PortError::new(PortErrorKind::Forbidden, msg)
        }
        RepoError::InvalidPatch(msg) | RepoError::InvalidQuery(msg) => {
            PortError::new(PortErrorKind::InvalidInput, msg)
        }
        RepoError::PreconditionFailed { expected, actual } => PortError::new(
            PortErrorKind::Conflict,
            format!(
                "precondition failed: expected {}, actual {}",
                expected.0, actual.0
            ),
        ),
        RepoError::WriterNotBound { namespace, writer } => PortError::new(
            PortErrorKind::Conflict,
            format!("writer '{writer}' is not bound in namespace '{namespace}'"),
        ),
        RepoError::EngineHandingOff => {
            PortError::new(PortErrorKind::Unavailable, "repo engine is handing off")
        }
        RepoError::Suspended => PortError::new(PortErrorKind::Unavailable, "repo engine suspended"),
        RepoError::ReceiveHalted { namespace } => PortError::new(
            PortErrorKind::Unavailable,
            format!("receiving halted for workspace '{namespace}'"),
        ),
        RepoError::AtRest { kind, message } => {
            let port_kind = match kind {
                AtRestErrorKind::KeyRequired => PortErrorKind::Unavailable,
                AtRestErrorKind::KeyMismatch => PortErrorKind::Forbidden,
                AtRestErrorKind::Corrupt => PortErrorKind::Internal,
            };
            PortError::new(
                port_kind,
                format!("at-rest encryption ({kind:?}): {message}"),
            )
        }
        RepoError::RoostError { kind, message } => {
            let port_kind = match kind {
                RoostErrorKind::Stale | RoostErrorKind::Conflict | RoostErrorKind::Sealed => {
                    PortErrorKind::Conflict
                }
                RoostErrorKind::Pending => PortErrorKind::Unavailable,
                RoostErrorKind::Unauthorized => PortErrorKind::Forbidden,
                RoostErrorKind::Invalid => PortErrorKind::InvalidInput,
            };
            PortError::new(port_kind, message)
        }
        RepoError::Unsupported(msg) | RepoError::UnsupportedAnalyzer(msg) => {
            PortError::new(PortErrorKind::CapabilityUnavailable, msg)
        }
        RepoError::BudgetExceeded(msg)
        | RepoError::CursorStale(msg)
        | RepoError::Cancelled(msg) => PortError::new(PortErrorKind::Conflict, msg),
        RepoError::Protocol(msg) if is_streams_http_403_protocol_msg(&msg) => {
            PortError::new(PortErrorKind::Forbidden, msg)
        }
        RepoError::Protocol(msg) if is_transient_streams_msg(&msg) => {
            PortError::retryable(msg, None)
        }
        RepoError::Storage(msg) | RepoError::Protocol(msg) => {
            PortError::new(PortErrorKind::Internal, msg)
        }
    }
}
