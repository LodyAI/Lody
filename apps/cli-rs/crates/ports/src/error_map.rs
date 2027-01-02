#![forbid(unsafe_code)]

use crate::error::ErrorCode;

/// Structured log error class corresponding to `lody_telemetry::ErrorClass`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorClass {
    Retryable,
    Actionable,
    Invariant,
}

impl ErrorClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Retryable => "retryable",
            Self::Actionable => "actionable",
            Self::Invariant => "invariant",
        }
    }
}

const APP_RPC_INVALID_PARAMS: i64 = -32602;
const APP_RPC_INTERNAL_ERROR: i64 = -32603;
const APP_RPC_BUSY: i64 = -32001;
const APP_RPC_FORBIDDEN: i64 = -32002;
const APP_RPC_TIMEOUT: i64 = -32003;
const APP_RPC_CONFLICT: i64 = -32004;
const APP_RPC_UNAVAILABLE: i64 = -32005;
const APP_RPC_UNAUTHORIZED: i64 = -32006;
const APP_RPC_NOT_FOUND: i64 = -32008;

impl ErrorCode {
    /// Single-source HTTP status code mapping for all `ErrorCode` variants.
    pub const fn http_status(self) -> u16 {
        match self {
            Self::InvalidInput
            | Self::PathInvalid
            | Self::SessionParentCycle
            | Self::SessionAmbiguous => 400,
            Self::Unauthorized | Self::AuthExpired => 401,
            Self::Forbidden
            | Self::EntitlementReadOnly
            | Self::MachineIdMismatch
            | Self::E2eeDeviceRevoked
            | Self::E2eeMemberRemoved
            | Self::E2eeWorkspaceLocked
            | Self::E2eeNotEncrypted
            | Self::PeerDenied => 403,
            Self::NotFound
            | Self::SessionNotFound
            | Self::TerminalNotFound
            | Self::SessionDeleted
            | Self::E2eeMissingBinding
            | Self::E2eeNotPinned
            | Self::E2eeCustodyNotInitialized
            | Self::E2eeCustodyEmpty => 404,
            Self::Conflict
            | Self::SessionArchived
            | Self::TerminalLimitExceeded
            | Self::E2eeUpgradeRequired
            | Self::E2eeMachineBindingConflict
            | Self::E2eeMachineIdentityLost
            | Self::RoostIdentityConflict
            | Self::RoostPatchConflict => 409,
            Self::HistoryBudgetExceeded => 413,
            Self::RateLimited => 429,
            Self::CapabilityUnavailable
            | Self::WorkdirUnavailable
            | Self::MachineSigningUnavailable
            | Self::UpstreamUnavailable
            | Self::RpcUnavailable
            | Self::MachineUnavailable
            | Self::MachineOffline
            | Self::RoostCatchingUp
            | Self::SessionActorClosed
            | Self::E2eeNotOpen
            | Self::E2eeRpcClosed
            | Self::E2eeLocalAgentPending
            | Self::E2eePeerMissing => 503,
            Self::Timeout | Self::RpcPreSendTimeout => 504,
            Self::Internal => 500,
        }
    }

    /// Single-source JSON-RPC 2.0 application-server error code mapping.
    pub const fn app_rpc_code(self) -> i64 {
        match self {
            Self::InvalidInput
            | Self::PathInvalid
            | Self::SessionParentCycle
            | Self::SessionAmbiguous => APP_RPC_INVALID_PARAMS,
            Self::Unauthorized
            | Self::AuthExpired
            | Self::E2eeDeviceRevoked
            | Self::E2eeMemberRemoved => APP_RPC_UNAUTHORIZED,
            Self::Forbidden
            | Self::EntitlementReadOnly
            | Self::E2eeWorkspaceLocked
            | Self::E2eeNotEncrypted
            | Self::PeerDenied => APP_RPC_FORBIDDEN,
            Self::NotFound
            | Self::SessionNotFound
            | Self::TerminalNotFound
            | Self::SessionDeleted
            | Self::E2eeMissingBinding
            | Self::E2eeNotPinned
            | Self::E2eeCustodyNotInitialized
            | Self::E2eeCustodyEmpty => APP_RPC_NOT_FOUND,
            Self::MachineIdMismatch
            | Self::Conflict
            | Self::SessionArchived
            | Self::TerminalLimitExceeded
            | Self::E2eeUpgradeRequired
            | Self::E2eeMachineBindingConflict
            | Self::E2eeMachineIdentityLost
            | Self::RoostIdentityConflict
            | Self::RoostPatchConflict => APP_RPC_CONFLICT,
            Self::CapabilityUnavailable
            | Self::WorkdirUnavailable
            | Self::MachineSigningUnavailable
            | Self::UpstreamUnavailable
            | Self::RpcUnavailable
            | Self::MachineUnavailable
            | Self::MachineOffline
            | Self::RoostCatchingUp
            | Self::HistoryBudgetExceeded
            | Self::SessionActorClosed
            | Self::E2eeNotOpen
            | Self::E2eeRpcClosed
            | Self::E2eeLocalAgentPending
            | Self::E2eePeerMissing => APP_RPC_UNAVAILABLE,
            Self::RateLimited => APP_RPC_BUSY,
            Self::Timeout | Self::RpcPreSendTimeout => APP_RPC_TIMEOUT,
            Self::Internal => APP_RPC_INTERNAL_ERROR,
        }
    }

    /// Single-source diagnostic log class derived directly from `ErrorCode`.
    pub const fn log_class(self) -> ErrorClass {
        match self {
            Self::Timeout
            | Self::RpcPreSendTimeout
            | Self::UpstreamUnavailable
            | Self::RpcUnavailable
            | Self::MachineUnavailable
            | Self::MachineOffline
            | Self::RoostCatchingUp
            | Self::RateLimited
            | Self::E2eeLocalAgentPending
            | Self::E2eePeerMissing
            | Self::MachineSigningUnavailable => ErrorClass::Retryable,
            Self::Internal => ErrorClass::Invariant,
            Self::InvalidInput
            | Self::PathInvalid
            | Self::Unauthorized
            | Self::AuthExpired
            | Self::Forbidden
            | Self::MachineIdMismatch
            | Self::NotFound
            | Self::SessionNotFound
            | Self::TerminalNotFound
            | Self::Conflict
            | Self::SessionArchived
            | Self::SessionDeleted
            | Self::SessionParentCycle
            | Self::SessionAmbiguous
            | Self::TerminalLimitExceeded
            | Self::CapabilityUnavailable
            | Self::WorkdirUnavailable
            | Self::HistoryBudgetExceeded
            | Self::SessionActorClosed
            | Self::E2eeDeviceRevoked
            | Self::E2eeMemberRemoved
            | Self::E2eeNotOpen
            | Self::E2eeWorkspaceLocked
            | Self::E2eeRpcClosed
            | Self::E2eeUpgradeRequired
            | Self::E2eeMissingBinding
            | Self::E2eeNotEncrypted
            | Self::E2eeNotPinned
            | Self::E2eeCustodyNotInitialized
            | Self::E2eeCustodyEmpty
            | Self::E2eeMachineBindingConflict
            | Self::E2eeMachineIdentityLost
            | Self::RoostIdentityConflict
            | Self::RoostPatchConflict
            | Self::PeerDenied
            | Self::EntitlementReadOnly => ErrorClass::Actionable,
        }
    }

    /// Single-source sysexits-aligned CLI process exit code (`1 | 2 | 69 | 75 | 77`).
    pub const fn cli_exit(self) -> u8 {
        match self {
            Self::InvalidInput
            | Self::PathInvalid
            | Self::SessionParentCycle
            | Self::SessionAmbiguous => 2,
            Self::Unauthorized
            | Self::AuthExpired
            | Self::Forbidden
            | Self::E2eeDeviceRevoked
            | Self::E2eeMemberRemoved
            | Self::E2eeWorkspaceLocked
            | Self::E2eeNotEncrypted
            | Self::PeerDenied
            | Self::EntitlementReadOnly => 77,
            Self::CapabilityUnavailable
            | Self::WorkdirUnavailable
            | Self::HistoryBudgetExceeded
            | Self::SessionActorClosed
            | Self::E2eeNotOpen
            | Self::E2eeRpcClosed => 69,
            Self::Timeout
            | Self::RpcPreSendTimeout
            | Self::UpstreamUnavailable
            | Self::RpcUnavailable
            | Self::MachineUnavailable
            | Self::MachineOffline
            | Self::RoostCatchingUp
            | Self::RateLimited
            | Self::E2eeLocalAgentPending
            | Self::E2eePeerMissing
            | Self::MachineSigningUnavailable => 75,
            Self::MachineIdMismatch
            | Self::NotFound
            | Self::SessionNotFound
            | Self::TerminalNotFound
            | Self::Conflict
            | Self::SessionArchived
            | Self::SessionDeleted
            | Self::TerminalLimitExceeded
            | Self::E2eeUpgradeRequired
            | Self::E2eeMissingBinding
            | Self::E2eeNotPinned
            | Self::E2eeCustodyNotInitialized
            | Self::E2eeCustodyEmpty
            | Self::E2eeMachineBindingConflict
            | Self::E2eeMachineIdentityLost
            | Self::RoostIdentityConflict
            | Self::RoostPatchConflict
            | Self::Internal => 1,
        }
    }

    /// Single-source uppercase MCP tool error code string.
    pub const fn mcp_tool_code(self) -> &'static str {
        match self {
            Self::InvalidInput => "INVALID_INPUT",
            Self::PathInvalid => "PATH_INVALID",
            Self::Unauthorized => "UNAUTHORIZED",
            Self::AuthExpired => "AUTH_EXPIRED",
            Self::Forbidden => "FORBIDDEN",
            Self::MachineIdMismatch => "MACHINE_ID_MISMATCH",
            Self::NotFound => "NOT_FOUND",
            Self::SessionNotFound => "SESSION_NOT_FOUND",
            Self::TerminalNotFound => "TERMINAL_NOT_FOUND",
            Self::Conflict => "CONFLICT",
            Self::SessionArchived => "SESSION_ARCHIVED",
            Self::SessionDeleted => "SESSION_DELETED",
            Self::SessionParentCycle => "SESSION_PARENT_CYCLE",
            Self::SessionAmbiguous => "SESSION_AMBIGUOUS",
            Self::TerminalLimitExceeded => "TERMINAL_LIMIT_EXCEEDED",
            Self::CapabilityUnavailable => "CAPABILITY_UNAVAILABLE",
            Self::WorkdirUnavailable => "WORKDIR_UNAVAILABLE",
            Self::MachineSigningUnavailable => "MACHINE_SIGNING_UNAVAILABLE",
            Self::EntitlementReadOnly => "ENTITLEMENT_READ_ONLY",
            Self::Timeout => "TIMEOUT",
            Self::RpcPreSendTimeout => "RPC_PRE_SEND_TIMEOUT",
            Self::UpstreamUnavailable => "UNAVAILABLE",
            Self::RpcUnavailable => "RPC_UNAVAILABLE",
            Self::MachineUnavailable => "MACHINE_UNAVAILABLE",
            Self::MachineOffline => "MACHINE_OFFLINE",
            Self::RoostCatchingUp => "ROOST_CATCHING_UP",
            Self::HistoryBudgetExceeded => "HISTORY_BUDGET_EXCEEDED",
            Self::SessionActorClosed => "SESSION_ACTOR_CLOSED",
            Self::RateLimited => "RATE_LIMITED",
            Self::E2eeDeviceRevoked => "E2EE_DEVICE_REVOKED",
            Self::E2eeMemberRemoved => "E2EE_MEMBER_REMOVED",
            Self::E2eeNotOpen => "E2EE_NOT_OPEN",
            Self::E2eeWorkspaceLocked => "E2EE_WORKSPACE_LOCKED",
            Self::E2eeRpcClosed => "E2EE_RPC_CLOSED",
            Self::E2eeUpgradeRequired => "E2EE_UPGRADE_REQUIRED",
            Self::E2eeMissingBinding => "E2EE_MISSING_BINDING",
            Self::E2eeNotEncrypted => "E2EE_NOT_ENCRYPTED",
            Self::E2eeNotPinned => "E2EE_NOT_PINNED",
            Self::E2eeCustodyNotInitialized => "E2EE_CUSTODY_NOT_INITIALIZED",
            Self::E2eeCustodyEmpty => "E2EE_CUSTODY_EMPTY",
            Self::E2eeMachineBindingConflict => "E2EE_MACHINE_BINDING_CONFLICT",
            Self::E2eeMachineIdentityLost => "E2EE_MACHINE_IDENTITY_LOST",
            Self::E2eeLocalAgentPending => "E2EE_LOCAL_AGENT_PENDING",
            Self::E2eePeerMissing => "E2EE_PEER_MISSING",
            Self::RoostIdentityConflict => "ROOST_IDENTITY_CONFLICT",
            Self::RoostPatchConflict => "ROOST_PATCH_CONFLICT",
            Self::PeerDenied => "PEER_DENIED",
            Self::Internal => "INTERNAL",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::{ErrorDisposition, PortError};
    use std::collections::BTreeSet;

    fn variant_index(code: ErrorCode) -> usize {
        match code {
            ErrorCode::InvalidInput => 0,
            ErrorCode::PathInvalid => 1,
            ErrorCode::Unauthorized => 2,
            ErrorCode::AuthExpired => 3,
            ErrorCode::Forbidden => 4,
            ErrorCode::MachineIdMismatch => 5,
            ErrorCode::NotFound => 6,
            ErrorCode::SessionNotFound => 7,
            ErrorCode::TerminalNotFound => 8,
            ErrorCode::Conflict => 9,
            ErrorCode::SessionArchived => 10,
            ErrorCode::SessionDeleted => 11,
            ErrorCode::SessionParentCycle => 12,
            ErrorCode::SessionAmbiguous => 13,
            ErrorCode::TerminalLimitExceeded => 14,
            ErrorCode::CapabilityUnavailable => 15,
            ErrorCode::WorkdirUnavailable => 16,
            ErrorCode::MachineSigningUnavailable => 17,
            ErrorCode::EntitlementReadOnly => 18,
            ErrorCode::Timeout => 19,
            ErrorCode::UpstreamUnavailable => 20,
            ErrorCode::RateLimited => 21,
            ErrorCode::Internal => 22,
            ErrorCode::RpcPreSendTimeout => 23,
            ErrorCode::RpcUnavailable => 24,
            ErrorCode::MachineUnavailable => 25,
            ErrorCode::MachineOffline => 26,
            ErrorCode::RoostCatchingUp => 27,
            ErrorCode::HistoryBudgetExceeded => 28,
            ErrorCode::SessionActorClosed => 29,
            ErrorCode::E2eeDeviceRevoked => 30,
            ErrorCode::E2eeMemberRemoved => 31,
            ErrorCode::E2eeNotOpen => 32,
            ErrorCode::E2eeWorkspaceLocked => 33,
            ErrorCode::E2eeRpcClosed => 34,
            ErrorCode::E2eeUpgradeRequired => 35,
            ErrorCode::E2eeMissingBinding => 36,
            ErrorCode::E2eeNotEncrypted => 37,
            ErrorCode::E2eeNotPinned => 38,
            ErrorCode::E2eeCustodyNotInitialized => 39,
            ErrorCode::E2eeCustodyEmpty => 40,
            ErrorCode::E2eeMachineBindingConflict => 41,
            ErrorCode::E2eeMachineIdentityLost => 42,
            ErrorCode::E2eeLocalAgentPending => 43,
            ErrorCode::E2eePeerMissing => 44,
            ErrorCode::RoostIdentityConflict => 45,
            ErrorCode::RoostPatchConflict => 46,
            ErrorCode::PeerDenied => 47,
        }
    }

    #[test]
    fn error_code_all_list_and_single_source_mappings_are_exhaustive_and_consistent() {
        let mut seen_idx = BTreeSet::new();
        let mut seen_str = BTreeSet::new();
        let mut seen_mcp = BTreeSet::new();
        for &code in ErrorCode::ALL {
            assert!(
                seen_idx.insert(variant_index(code)),
                "duplicate variant in ErrorCode::ALL: {code:?}"
            );
            assert!(
                seen_str.insert(code.as_str()),
                "duplicate as_str() for {code:?}"
            );
            assert!(
                seen_mcp.insert(code.mcp_tool_code()),
                "duplicate mcp_tool_code() for {code:?}"
            );
            assert!((400..=599).contains(&code.http_status()));
            assert!(matches!(code.cli_exit(), 1 | 2 | 69 | 75 | 77));
            assert_ne!(
                code.app_rpc_code(),
                -32601,
                "{code:?} must not alias METHOD_NOT_FOUND"
            );
            let err = PortError::with_code(code, "msg");
            assert_eq!(err.code(), code);
            assert_eq!(err.kind(), code.default_kind());
            assert_eq!(err.disposition(), code.default_disposition());
        }

        assert_eq!(ErrorCode::NotFound.app_rpc_code(), -32008);
        assert_eq!(
            ErrorCode::AuthExpired.default_disposition(),
            ErrorDisposition::AuthExpired
        );
        assert!(
            !ErrorCode::AuthExpired
                .default_disposition()
                .is_auth_revoked()
        );
        assert!(
            ErrorCode::Unauthorized
                .default_disposition()
                .is_auth_revoked()
        );
        assert!(
            ErrorCode::MachineSigningUnavailable
                .default_disposition()
                .is_retryable()
        );
        assert_eq!(
            ErrorCode::MachineSigningUnavailable.log_class(),
            ErrorClass::Retryable
        );
        assert_eq!(ErrorCode::MachineSigningUnavailable.cli_exit(), 75);
        assert_eq!(ErrorCode::WorkdirUnavailable.cli_exit(), 69);
        assert_eq!(ErrorCode::PathInvalid.http_status(), 400);
        assert_eq!(ErrorCode::PathInvalid.cli_exit(), 2);
        assert_eq!(ErrorCode::Internal.log_class(), ErrorClass::Invariant);
    }
}
