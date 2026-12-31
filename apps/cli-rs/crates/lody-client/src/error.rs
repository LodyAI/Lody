use lody_ports::{PortError, PortErrorKind};
use loro_repo_client::loro_repo_types::{
    AtRestErrorKind, RepoError, RoomKey, RoomUploadFailure, RoomUploadFailureKind, RoostErrorKind,
};
use loro_repo_client::{ClientError, Namespace, SyncReport};

fn is_streams_http_403_protocol_msg(msg: &str) -> bool {
    msg.contains("rejected the write") || msg.contains("write denied")
}

/// The engine reports a dropped network, a timeout, a busy gateway and a token it is about to
/// replace as plain protocol errors. Callers retry only what is marked retryable, so without this
/// an Agent waiting for a message would give up while the network is away.
fn is_transient_streams_msg(msg: &str) -> bool {
    msg.starts_with("durable streams transient error")
        || msg.starts_with("durable streams request timed out")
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

/// Pushes `rooms`, failing when the engine could not upload one of them.
///
/// The engine isolates a refused or timed-out room so its siblings keep uploading, and then
/// returns a successful report. Callers here wait for specific rooms, so for them it is an error.
/// The report counts every room of the workspace, so failures of other rooms are taken out of it.
pub(crate) async fn push_rooms(
    ns: &Namespace,
    rooms: &[RoomKey],
    remote_id: Option<&str>,
) -> Result<SyncReport, ClientError> {
    let mut report = ns.sync_rooms(rooms.to_vec(), remote_id, false).await?;
    if report.blocked_rooms == 0 {
        return Ok(report);
    }
    let statuses = ns.remote_status(remote_id).await?;
    let failure = statuses
        .iter()
        .flat_map(|status| &status.upload_failures)
        .find(|failure| rooms.contains(&failure.room));
    if let Some(failure) = failure {
        return Err(upload_failure_err(failure));
    }
    let others = statuses
        .iter()
        .flat_map(|status| {
            status.upload_failures.iter().filter(|failure| {
                status
                    .blocked_rooms
                    .iter()
                    .all(|blocked| blocked.room != failure.room)
            })
        })
        .count();
    report.blocked_rooms = report.blocked_rooms.saturating_sub(others);
    Ok(report)
}

/// Rebuilds the message the engine uses for the same failure of a whole remote, which the
/// classifiers above match on.
fn upload_failure_err(failure: &RoomUploadFailure) -> ClientError {
    let message = &failure.message;
    ClientError::Rpc(RepoError::Protocol(match failure.kind {
        RoomUploadFailureKind::Forbidden => {
            format!("durable streams rejected the write: {message}")
        }
        RoomUploadFailureKind::Timeout => format!("durable streams request timed out: {message}"),
        _ => message.clone(),
    }))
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

#[cfg(test)]
mod tests {
    use super::*;

    /// A timeout reads as "network away": callers retry only errors marked retryable.
    #[test]
    fn engine_timeouts_are_retryable() {
        let timed_out = RepoError::Protocol("durable streams request timed out: 15s".into());
        assert!(
            map_client_err(ClientError::Rpc(timed_out))
                .disposition
                .is_retryable()
        );
    }
}
