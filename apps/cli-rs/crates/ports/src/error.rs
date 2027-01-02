#![forbid(unsafe_code)]

use crate::acp_failure::AcpFailure;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortErrorKind {
    InvalidInput,
    Unauthorized,
    Forbidden,
    NotFound,
    Conflict,
    CapabilityUnavailable,
    EntitlementReadOnly,
    Timeout,
    Unavailable,
    Internal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidInput,
    PathInvalid,
    Unauthorized,
    AuthExpired,
    Forbidden,
    MachineIdMismatch,
    NotFound,
    SessionNotFound,
    TerminalNotFound,
    Conflict,
    SessionArchived,
    SessionDeleted,
    SessionParentCycle,
    SessionAmbiguous,
    TerminalLimitExceeded,
    CapabilityUnavailable,
    WorkdirUnavailable,
    MachineSigningUnavailable,
    EntitlementReadOnly,
    Timeout,
    UpstreamUnavailable,
    RateLimited,
    Internal,
}

impl ErrorCode {
    pub const ALL: &'static [Self] = &[
        Self::InvalidInput,
        Self::PathInvalid,
        Self::Unauthorized,
        Self::AuthExpired,
        Self::Forbidden,
        Self::MachineIdMismatch,
        Self::NotFound,
        Self::SessionNotFound,
        Self::TerminalNotFound,
        Self::Conflict,
        Self::SessionArchived,
        Self::SessionDeleted,
        Self::SessionParentCycle,
        Self::SessionAmbiguous,
        Self::TerminalLimitExceeded,
        Self::CapabilityUnavailable,
        Self::WorkdirUnavailable,
        Self::MachineSigningUnavailable,
        Self::EntitlementReadOnly,
        Self::Timeout,
        Self::UpstreamUnavailable,
        Self::RateLimited,
        Self::Internal,
    ];

    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid_input",
            Self::PathInvalid => "path_invalid",
            Self::Unauthorized => "unauthorized",
            Self::AuthExpired => "auth_expired",
            Self::Forbidden => "forbidden",
            Self::MachineIdMismatch => "machine_id_mismatch",
            Self::NotFound => "not_found",
            Self::SessionNotFound => "session_not_found",
            Self::TerminalNotFound => "terminal_not_found",
            Self::Conflict => "conflict",
            Self::SessionArchived => "session_archived",
            Self::SessionDeleted => "session_deleted",
            Self::SessionParentCycle => "session_parent_cycle",
            Self::SessionAmbiguous => "session_ambiguous",
            Self::TerminalLimitExceeded => "terminal_limit_exceeded",
            Self::CapabilityUnavailable => "capability_unavailable",
            Self::WorkdirUnavailable => "workdir_unavailable",
            Self::MachineSigningUnavailable => "machine_signing_unavailable",
            Self::EntitlementReadOnly => "entitlement_read_only",
            Self::Timeout => "timeout",
            Self::UpstreamUnavailable => "upstream_unavailable",
            Self::RateLimited => "rate_limited",
            Self::Internal => "internal",
        }
    }

    pub const fn default_kind(self) -> PortErrorKind {
        match self {
            Self::InvalidInput
            | Self::PathInvalid
            | Self::SessionParentCycle
            | Self::SessionAmbiguous => PortErrorKind::InvalidInput,
            Self::Unauthorized | Self::AuthExpired => PortErrorKind::Unauthorized,
            Self::Forbidden => PortErrorKind::Forbidden,
            Self::MachineIdMismatch
            | Self::Conflict
            | Self::SessionArchived
            | Self::TerminalLimitExceeded => PortErrorKind::Conflict,
            Self::NotFound
            | Self::SessionNotFound
            | Self::TerminalNotFound
            | Self::SessionDeleted => PortErrorKind::NotFound,
            Self::CapabilityUnavailable => PortErrorKind::CapabilityUnavailable,
            Self::EntitlementReadOnly => PortErrorKind::EntitlementReadOnly,
            Self::Timeout => PortErrorKind::Timeout,
            Self::WorkdirUnavailable
            | Self::MachineSigningUnavailable
            | Self::UpstreamUnavailable
            | Self::RateLimited => PortErrorKind::Unavailable,
            Self::Internal => PortErrorKind::Internal,
        }
    }

    pub const fn default_disposition(self) -> ErrorDisposition {
        match self {
            Self::InvalidInput
            | Self::PathInvalid
            | Self::NotFound
            | Self::SessionNotFound
            | Self::TerminalNotFound
            | Self::SessionDeleted
            | Self::SessionParentCycle
            | Self::SessionAmbiguous
            | Self::Forbidden
            | Self::EntitlementReadOnly => ErrorDisposition::ClientInvalid,
            Self::Unauthorized => ErrorDisposition::AuthExpired,
            Self::AuthExpired => ErrorDisposition::AuthExpired,
            Self::MachineIdMismatch
            | Self::Conflict
            | Self::SessionArchived
            | Self::TerminalLimitExceeded => ErrorDisposition::Conflict,
            Self::CapabilityUnavailable | Self::WorkdirUnavailable => ErrorDisposition::Unavailable,
            Self::Timeout
            | Self::UpstreamUnavailable
            | Self::RateLimited
            | Self::MachineSigningUnavailable => ErrorDisposition::Retryable {
                retry_after_ms: None,
            },
            Self::Internal => ErrorDisposition::Fatal,
        }
    }
}

impl From<PortErrorKind> for ErrorCode {
    fn from(kind: PortErrorKind) -> Self {
        match kind {
            PortErrorKind::InvalidInput => Self::InvalidInput,
            PortErrorKind::Unauthorized => Self::Unauthorized,
            PortErrorKind::Forbidden => Self::Forbidden,
            PortErrorKind::NotFound => Self::NotFound,
            PortErrorKind::Conflict => Self::Conflict,
            PortErrorKind::CapabilityUnavailable => Self::CapabilityUnavailable,
            PortErrorKind::EntitlementReadOnly => Self::EntitlementReadOnly,
            PortErrorKind::Timeout => Self::Timeout,
            PortErrorKind::Unavailable => Self::UpstreamUnavailable,
            PortErrorKind::Internal => Self::Internal,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ErrorDisposition {
    Retryable { retry_after_ms: Option<u64> },
    AuthExpired,
    AuthRevoked,
    ClientInvalid,
    Conflict,
    Unavailable,
    Fatal,
}

impl ErrorDisposition {
    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Retryable { .. })
    }

    pub fn is_auth_expired(&self) -> bool {
        matches!(self, Self::AuthExpired)
    }

    pub fn is_auth_revoked(&self) -> bool {
        matches!(self, Self::AuthRevoked)
    }
}

#[derive(Debug, Clone, Serialize, Error)]
#[error("{kind:?}: {message}")]
pub struct PortError {
    pub kind: PortErrorKind,
    pub code: ErrorCode,
    pub disposition: ErrorDisposition,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_after_ms: Option<u64>,
    #[source]
    #[serde(skip)]
    pub source: Option<Arc<dyn std::error::Error + Send + Sync>>,
    #[serde(skip)]
    acp_failure: Option<Arc<AcpFailure>>,
}

impl PartialEq for PortError {
    fn eq(&self, other: &Self) -> bool {
        self.kind == other.kind
            && self.code == other.code
            && self.disposition == other.disposition
            && self.retry_after_ms == other.retry_after_ms
            && self.message == other.message
    }
}

impl Eq for PortError {}

impl PortError {
    pub fn new(kind: PortErrorKind, message: impl Into<String>) -> Self {
        let code = ErrorCode::from(kind);
        let disposition = code.default_disposition();
        Self {
            kind,
            code,
            disposition,
            message: message.into(),
            retry_after_ms: None,
            source: None,
            acp_failure: None,
        }
    }

    pub fn with_code(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            kind: code.default_kind(),
            code,
            disposition: code.default_disposition(),
            message: message.into(),
            retry_after_ms: None,
            source: None,
            acp_failure: None,
        }
    }

    /// Returns the error category derived from `self.code`.
    pub fn kind(&self) -> PortErrorKind {
        self.code.default_kind()
    }

    /// Returns the canonical structured error code.
    pub fn code(&self) -> ErrorCode {
        self.code
    }

    /// Returns the disposition derived from `self.code` (preserving `retry_after_ms` override
    /// and explicit `AuthRevoked` constructed via [`PortError::auth_revoked`]).
    pub fn disposition(&self) -> ErrorDisposition {
        match self.code.default_disposition() {
            ErrorDisposition::Retryable { .. } => ErrorDisposition::Retryable {
                retry_after_ms: self.retry_after_ms,
            },
            _ if self.code == ErrorCode::Unauthorized
                && self.disposition == ErrorDisposition::AuthRevoked =>
            {
                ErrorDisposition::AuthRevoked
            }
            other => other,
        }
    }

    /// Returns the human-readable error message.
    pub fn message(&self) -> &str {
        &self.message
    }

    /// Returns the optional retry-after hint in milliseconds for retryable errors.
    pub fn retry_after_ms(&self) -> Option<u64> {
        self.retry_after_ms
    }

    /// Overrides `retry_after_ms` for retryable error codes; non-retryable dispositions remain derived from `code`.
    pub fn with_disposition(mut self, disposition: ErrorDisposition) -> Self {
        if let ErrorDisposition::Retryable { retry_after_ms } = disposition
            && matches!(
                self.code.default_disposition(),
                ErrorDisposition::Retryable { .. }
            )
        {
            self.retry_after_ms = retry_after_ms;
            self.disposition = ErrorDisposition::Retryable { retry_after_ms };
        }
        self
    }

    /// Attaches an explicit `retry_after_ms` hint to a retryable error.
    pub fn with_retry_after(mut self, retry_after_ms: u64) -> Self {
        if matches!(
            self.code.default_disposition(),
            ErrorDisposition::Retryable { .. }
        ) {
            self.retry_after_ms = Some(retry_after_ms);
            self.disposition = ErrorDisposition::Retryable {
                retry_after_ms: Some(retry_after_ms),
            };
        }
        self
    }

    pub fn with_source<E>(mut self, err: E) -> Self
    where
        E: std::error::Error + Send + Sync + 'static,
    {
        self.source = Some(Arc::new(err));
        self
    }

    pub(crate) fn with_source_arc(mut self, err: Arc<dyn std::error::Error + Send + Sync>) -> Self {
        self.source = Some(err);
        self
    }

    pub fn with_acp_failure(mut self, failure: AcpFailure) -> Self {
        let arc = Arc::new(failure);
        if self.source.is_none() {
            self.source = Some(Arc::clone(&arc) as Arc<dyn std::error::Error + Send + Sync>);
        }
        self.acp_failure = Some(arc);
        self
    }

    pub(crate) fn with_acp_failure_arc(mut self, failure: Arc<AcpFailure>) -> Self {
        self.acp_failure = Some(failure);
        self
    }

    pub fn acp_failure(&self) -> Option<&AcpFailure> {
        self.acp_failure.as_deref()
    }

    pub fn from_source<E>(kind: PortErrorKind, message: impl Into<String>, err: E) -> Self
    where
        E: std::error::Error + Send + Sync + 'static,
    {
        Self::new(kind, message).with_source(err)
    }

    pub fn retryable(message: impl Into<String>, retry_after_ms: Option<u64>) -> Self {
        Self::with_code(ErrorCode::UpstreamUnavailable, message)
            .with_disposition(ErrorDisposition::Retryable { retry_after_ms })
    }

    pub fn auth_revoked(message: impl Into<String>) -> Self {
        let mut err = Self::with_code(ErrorCode::Unauthorized, message);
        err.disposition = ErrorDisposition::AuthRevoked;
        err
    }

    pub fn machine_id_mismatch() -> Self {
        Self::with_code(ErrorCode::MachineIdMismatch, "machine id mismatch")
    }

    pub fn session_archived(session_id: impl AsRef<str>) -> Self {
        Self::with_code(
            ErrorCode::SessionArchived,
            format!("session '{}' is archived", session_id.as_ref()),
        )
    }

    pub fn session_deleted(session_id: impl AsRef<str>) -> Self {
        Self::with_code(
            ErrorCode::SessionDeleted,
            format!("session '{}' has been deleted", session_id.as_ref()),
        )
    }

    pub fn capability_unavailable(feature: &str) -> Self {
        Self::with_code(
            ErrorCode::CapabilityUnavailable,
            format!("capability '{feature}' is not configured on this host or backend profile"),
        )
    }

    pub fn entitlement_read_only(reason: impl Into<String>) -> Self {
        Self::with_code(ErrorCode::EntitlementReadOnly, reason)
    }

    pub fn auth_expired(message: impl Into<String>) -> Self {
        Self::with_code(ErrorCode::AuthExpired, message)
    }

    pub fn machine_signing_unavailable(message: impl Into<String>) -> Self {
        Self::with_code(ErrorCode::MachineSigningUnavailable, message)
    }

    pub fn workdir_unavailable(message: impl Into<String>) -> Self {
        Self::with_code(ErrorCode::WorkdirUnavailable, message)
    }

    pub fn path_invalid(message: impl Into<String>) -> Self {
        Self::with_code(ErrorCode::PathInvalid, message)
    }
}

pub type PortResult<T> = Result<T, PortError>;

#[cfg(test)]
mod tests {
    use super::*;
    use std::error::Error as StdError;
    use std::io;

    #[test]
    fn port_error_preserves_source_chain_and_equality() {
        let io_err = io::Error::new(io::ErrorKind::TimedOut, "socket timed out");
        let err = PortError::from_source(PortErrorKind::Timeout, "upstream read failed", io_err);
        assert_eq!(err.kind, PortErrorKind::Timeout);
        assert_eq!(err.code, ErrorCode::Timeout);
        assert!(err.disposition.is_retryable());
        let src = err.source().expect("underlying source preserved");
        assert!(src.to_string().contains("socket timed out"));

        let same_without_source = PortError::new(PortErrorKind::Timeout, "upstream read failed");
        assert_eq!(err, same_without_source);
    }

    #[test]
    fn error_code_and_disposition_constructors_map_consistently() {
        let auth = PortError::auth_revoked("token revoked");
        assert_eq!(auth.code, ErrorCode::Unauthorized);
        assert_eq!(auth.code.as_str(), "unauthorized");
        assert!(auth.disposition.is_auth_revoked());
        assert!(auth.disposition().is_auth_revoked());
        assert!(!auth.disposition.is_retryable());

        let plain_401 = PortError::with_code(ErrorCode::Unauthorized, "plain 401");
        assert_eq!(plain_401.code(), ErrorCode::Unauthorized);
        assert_eq!(plain_401.kind(), PortErrorKind::Unauthorized);
        assert_eq!(plain_401.disposition(), ErrorDisposition::AuthExpired);
        assert!(plain_401.disposition().is_auth_expired());
        assert!(!plain_401.disposition().is_auth_revoked());

        let forged = PortError::with_code(ErrorCode::Unauthorized, "plain 401")
            .with_disposition(ErrorDisposition::AuthRevoked);
        assert_eq!(forged.disposition(), ErrorDisposition::AuthExpired);
        assert!(!forged.disposition().is_auth_revoked());

        let retry = PortError::retryable("gateway busy", Some(2500));
        assert_eq!(retry.code, ErrorCode::UpstreamUnavailable);
        assert_eq!(
            retry.disposition,
            ErrorDisposition::Retryable {
                retry_after_ms: Some(2500)
            }
        );
        assert!(retry.disposition.is_retryable());

        let mismatch = PortError::machine_id_mismatch();
        assert_eq!(mismatch.code, ErrorCode::MachineIdMismatch);
        assert_eq!(mismatch.kind, PortErrorKind::Conflict);
        assert_eq!(mismatch.disposition, ErrorDisposition::Conflict);

        let archived = PortError::session_archived("sess_1");
        assert_eq!(archived.code, ErrorCode::SessionArchived);
        assert_eq!(archived.kind, PortErrorKind::Conflict);
        assert!(archived.message.contains("sess_1"));

        let cap = PortError::capability_unavailable("cloud_sync");
        assert_eq!(cap.code, ErrorCode::CapabilityUnavailable);
        assert_eq!(cap.disposition, ErrorDisposition::Unavailable);

        let ro = PortError::entitlement_read_only("expired");
        assert_eq!(ro.code, ErrorCode::EntitlementReadOnly);
        assert_eq!(ro.disposition, ErrorDisposition::ClientInvalid);

        let expired = PortError::auth_expired("jwt expired");
        assert_eq!(expired.code(), ErrorCode::AuthExpired);
        assert_eq!(expired.kind(), PortErrorKind::Unauthorized);
        assert!(expired.disposition().is_auth_expired());
        assert!(!expired.disposition().is_auth_revoked());

        let signing = PortError::machine_signing_unavailable("key locked").with_retry_after(1500);
        assert_eq!(signing.code(), ErrorCode::MachineSigningUnavailable);
        assert_eq!(signing.kind(), PortErrorKind::Unavailable);
        assert_eq!(signing.retry_after_ms(), Some(1500));
        assert!(signing.disposition().is_retryable());

        let workdir = PortError::workdir_unavailable("/missing/dir");
        assert_eq!(workdir.code(), ErrorCode::WorkdirUnavailable);
        assert_eq!(workdir.disposition(), ErrorDisposition::Unavailable);

        let path_err = PortError::path_invalid("must be absolute");
        assert_eq!(path_err.code(), ErrorCode::PathInvalid);
        assert_eq!(path_err.kind(), PortErrorKind::InvalidInput);
        assert_eq!(path_err.disposition(), ErrorDisposition::ClientInvalid);

        // Non-retryable code ignores non-retryable disposition overrides; code stays single source of truth.
        let non_retry = PortError::with_code(ErrorCode::Forbidden, "denied")
            .with_disposition(ErrorDisposition::AuthRevoked);
        assert_eq!(non_retry.disposition(), ErrorDisposition::ClientInvalid);
    }
}
