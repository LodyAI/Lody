#![forbid(unsafe_code)]

use lody_kernel::KernelError;
use lody_ports::{ErrorCode, ErrorDisposition, PortError, PortErrorKind};

pub fn kernel_error_to_port_error(err: KernelError) -> PortError {
    let message = err.to_string();
    match &err {
        KernelError::InvalidTransition { .. } => {
            PortError::with_code(ErrorCode::Conflict, message).with_source(err)
        }
        KernelError::SessionArchived { .. } => {
            PortError::with_code(ErrorCode::SessionArchived, message).with_source(err)
        }
        KernelError::TurnAlreadyActive { .. } => {
            PortError::with_code(ErrorCode::Conflict, message).with_source(err)
        }
        KernelError::PermissionNotPending { .. } => {
            PortError::with_code(ErrorCode::Conflict, message).with_source(err)
        }
        KernelError::ChildDelegationRejected { .. } => {
            PortError::with_code(ErrorCode::Forbidden, message)
                .with_disposition(ErrorDisposition::ClientInvalid)
                .with_source(err)
        }
        KernelError::InvalidScheduleExpression { .. } => {
            PortError::from_source(PortErrorKind::InvalidInput, message, err)
        }
        KernelError::InvalidInput { .. } => {
            PortError::from_source(PortErrorKind::InvalidInput, message, err)
        }
        KernelError::Conflict { .. } => {
            PortError::from_source(PortErrorKind::Conflict, message, err)
        }
    }
}

pub trait IntoPortError {
    fn into_port_error(self) -> PortError;
}

impl IntoPortError for KernelError {
    fn into_port_error(self) -> PortError {
        kernel_error_to_port_error(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::error::Error as StdError;

    #[test]
    fn kernel_error_converts_exhaustively_to_port_error_with_source() {
        let cases: Vec<(KernelError, ErrorCode, PortErrorKind)> = vec![
            (
                KernelError::InvalidTransition {
                    from: "idle".to_string(),
                    event: "complete".to_string(),
                },
                ErrorCode::Conflict,
                PortErrorKind::Conflict,
            ),
            (
                KernelError::SessionArchived {
                    session_id: "s1".to_string(),
                },
                ErrorCode::SessionArchived,
                PortErrorKind::Conflict,
            ),
            (
                KernelError::TurnAlreadyActive {
                    turn_id: "t1".to_string(),
                },
                ErrorCode::Conflict,
                PortErrorKind::Conflict,
            ),
            (
                KernelError::PermissionNotPending {
                    request_id: "p1".to_string(),
                },
                ErrorCode::Conflict,
                PortErrorKind::Conflict,
            ),
            (
                KernelError::ChildDelegationRejected {
                    reason: "depth exceeded".to_string(),
                },
                ErrorCode::Forbidden,
                PortErrorKind::Forbidden,
            ),
            (
                KernelError::InvalidScheduleExpression {
                    detail: "bad cron".to_string(),
                },
                ErrorCode::InvalidInput,
                PortErrorKind::InvalidInput,
            ),
            (
                KernelError::InvalidInput {
                    field: "name".to_string(),
                    reason: "empty".to_string(),
                },
                ErrorCode::InvalidInput,
                PortErrorKind::InvalidInput,
            ),
            (
                KernelError::Conflict {
                    detail: "duplicate".to_string(),
                },
                ErrorCode::Conflict,
                PortErrorKind::Conflict,
            ),
        ];

        for (kernel_err, expected_code, expected_kind) in cases {
            let expected_msg = kernel_err.to_string();
            let port_err = kernel_err.into_port_error();
            assert_eq!(port_err.code, expected_code);
            assert_eq!(port_err.kind, expected_kind);
            assert_eq!(port_err.message, expected_msg);
            let source = port_err.source().expect("kernel error source preserved");
            assert_eq!(source.to_string(), expected_msg);
        }
    }
}
