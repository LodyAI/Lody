#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum KernelError {
    #[error("invalid state transition from '{from}' on event '{event}'")]
    InvalidTransition { from: String, event: String },
    #[error("session '{session_id}' is archived")]
    SessionArchived { session_id: String },
    #[error("turn '{turn_id}' is already active")]
    TurnAlreadyActive { turn_id: String },
    #[error("permission request '{request_id}' is not pending")]
    PermissionNotPending { request_id: String },
    #[error("child delegation rejected: {reason}")]
    ChildDelegationRejected { reason: String },
    #[error("invalid schedule expression: {detail}")]
    InvalidScheduleExpression { detail: String },
    #[error("invalid input for '{field}': {reason}")]
    InvalidInput { field: String, reason: String },
    #[error("conflict: {detail}")]
    Conflict { detail: String },
}
