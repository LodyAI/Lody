use crate::{PortError, PortErrorKind, PortResult};
use std::future::Future;
use std::pin::Pin;

/// Typed HTTP status failure emitted by [`RpcStreamsHttp`] implementations.
///
/// Attached as the `source` of a [`PortError`] so callers inspect the exact HTTP
/// status code via [`RpcStreamHttpError::status_from_port_error`] instead of
/// parsing error message strings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("rpc_stream_http_{status}")]
pub struct RpcStreamHttpError {
    pub status: u16,
}

impl RpcStreamHttpError {
    /// Creates a typed HTTP status error for `status`.
    pub const fn new(status: u16) -> Self {
        Self { status }
    }

    /// Converts this HTTP status into a [`PortError`] carrying `self` as its source.
    pub fn into_port_error(self) -> PortError {
        let kind = match self.status {
            401 => PortErrorKind::Unauthorized,
            403 => PortErrorKind::Forbidden,
            404 => PortErrorKind::NotFound,
            410 => PortErrorKind::Conflict,
            408 | 504 => PortErrorKind::Timeout,
            _ => PortErrorKind::Unavailable,
        };
        PortError::new(kind, format!("rpc_stream_http_{}", self.status)).with_source(self)
    }

    /// Extracts the typed HTTP status code from `err`'s error source chain, if present.
    pub fn status_from_port_error(err: &PortError) -> Option<u16> {
        let mut current: Option<&(dyn std::error::Error + 'static)> = err
            .source
            .as_deref()
            .map(|s| s as &(dyn std::error::Error + 'static));
        while let Some(source) = current {
            if let Some(http_err) = source.downcast_ref::<Self>() {
                return Some(http_err.status);
            }
            current = source.source();
        }
        None
    }
}

/// Boxed async future returned by [`RpcStreamsHttp`] trait methods.
pub type RpcStreamsHttpFuture<'a, T> = Pin<Box<dyn Future<Output = PortResult<T>> + Send + 'a>>;

/// Host-owned HTTP adapter. No request replay, including after an ambiguous POST.
pub trait RpcStreamsHttp: Send + Sync {
    /// Create an application/json stream if absent.
    fn ensure<'a>(&'a self, url: &'a str, token: &'a str) -> RpcStreamsHttpFuture<'a, ()>;
    /// Capture the current response tail before submitting to a shared channel.
    fn tail<'a>(&'a self, url: &'a str, token: &'a str) -> RpcStreamsHttpFuture<'a, String>;
    /// Append exactly one pre-encoded application/json object without reserialization.
    fn append<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
        body: Vec<u8>,
    ) -> RpcStreamsHttpFuture<'a, ()>;
    /// Preserve the raw JSON batch so each response can be charged its actual wire size.
    fn read<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
        offset: &'a str,
    ) -> RpcStreamsHttpFuture<'a, (String, Vec<u8>)>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_stream_http_error_extracts_typed_status_without_string_parsing() {
        for (status, expected_kind) in [
            (401, PortErrorKind::Unauthorized),
            (403, PortErrorKind::Forbidden),
            (404, PortErrorKind::NotFound),
            (410, PortErrorKind::Conflict),
            (408, PortErrorKind::Timeout),
            (504, PortErrorKind::Timeout),
            (503, PortErrorKind::Unavailable),
        ] {
            let err = RpcStreamHttpError::new(status).into_port_error();
            assert_eq!(err.kind, expected_kind);
            assert_eq!(
                RpcStreamHttpError::status_from_port_error(&err),
                Some(status)
            );
        }

        // Plain string message without typed source returns None.
        let untyped = PortError::new(PortErrorKind::Unauthorized, "rpc_stream_http_401");
        assert_eq!(RpcStreamHttpError::status_from_port_error(&untyped), None);
    }
}
