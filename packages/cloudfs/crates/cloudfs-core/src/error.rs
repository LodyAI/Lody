//! Structured error taxonomy shared across all CloudFS backends.

use thiserror::Error;

/// Convenience result alias for CloudFS operations.
pub type CloudFsResult<T> = Result<T, CloudFsError>;

/// Backend-independent error classification for data-plane, mount, and migration operations.
#[derive(Debug, Error)]
pub enum CloudFsError {
    /// Target path or resource does not exist.
    #[error("not found: {path}")]
    NotFound { path: String },

    /// Target path already exists when exclusive creation or non-overwrite was requested.
    #[error("already exists: {path}")]
    AlreadyExists { path: String },

    /// Optimistic compare-and-swap revision check failed.
    #[error("revision conflict on {path}: {message}")]
    RevisionConflict {
        path: String,
        expected: Option<i64>,
        actual: Option<i64>,
        message: String,
    },

    /// Path failed structural validation, normalization, or symlink containment.
    #[error("invalid path `{path}`: {reason}")]
    InvalidPath { path: String, reason: String },

    /// Volume target failed backend or security validation.
    #[error("invalid volume target: {reason}")]
    InvalidTarget { reason: String },

    /// Caller supplied an invalid argument combination.
    #[error("invalid argument: {reason}")]
    InvalidArgument { reason: String },

    /// Credential was rejected as invalid or expired (HTTP 401).
    #[error("credential expired or unauthorized: {message}")]
    TokenExpired { message: String },

    /// Credential is valid but does not permit the requested path or operation (HTTP 403).
    #[error("access denied{}: {message}", path.as_deref().map(|p| format!(" on `{p}`")).unwrap_or_default())]
    ScopeDenied {
        path: Option<String>,
        message: String,
    },

    /// Backend storage capacity, file count, or single-file quota was exceeded.
    #[error("quota exceeded: {message}")]
    QuotaExceeded { message: String },

    /// Payload or listing exceeded the backend's hard size ceiling.
    #[error("payload too large{}: {message}", path.as_deref().map(|p| format!(" on `{p}`")).unwrap_or_default())]
    PayloadTooLarge {
        path: Option<String>,
        message: String,
    },

    /// Requested capability or mount driver is unsupported on this backend or host OS.
    #[error("unsupported operation `{operation}`: {reason}")]
    Unsupported { operation: String, reason: String },

    /// Backend, network transport, or host mount worker is temporarily unavailable.
    #[error("unavailable: {message}")]
    Unavailable { message: String },

    /// Underlying host filesystem I/O failure.
    #[error("io error ({context}): {source}")]
    Io {
        context: String,
        #[source]
        source: std::io::Error,
    },
}

impl CloudFsError {
    /// Returns `true` when the error represents a missing path or resource.
    pub fn is_not_found(&self) -> bool {
        matches!(self, Self::NotFound { .. })
    }

    /// Returns `true` when the error represents a CAS revision or existence conflict.
    pub fn is_conflict(&self) -> bool {
        matches!(
            self,
            Self::RevisionConflict { .. } | Self::AlreadyExists { .. }
        )
    }

    /// Returns `true` when retrying the operation may succeed without changing inputs.
    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Unavailable { .. })
    }
}
