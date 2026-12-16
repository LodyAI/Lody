//! Shared micro-utilities for parameter decoding, CSPRNG, hex validation, and error helpers.

use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_repo_client::ClientError;
use loro_repo_client::loro_repo_types::RepoError;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

/// Decodes a runtime JSON-RPC parameter object into `T`, returning a canonical
/// `invalid_params: <method>: <err>` error on mismatch.
pub(crate) fn decode_params<T: DeserializeOwned>(method: &str, params: Value) -> PortResult<T> {
    serde_json::from_value(params).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid_params: {method}: {err}"),
        )
    })
}

/// Serializes a runtime JSON-RPC reply value into `serde_json::Value`.
pub(crate) fn encode_result<T: Serialize>(method: &str, value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("serialize runtime {method} result: {err}"),
            err,
        )
    })
}

/// Fills a fixed-size buffer from the OS CSPRNG.
pub(crate) fn random_bytes<const N: usize>() -> PortResult<[u8; N]> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("CSPRNG unavailable: {err}"),
        )
    })?;
    Ok(buf)
}

/// Generates a random RFC 4122 v4 UUID string using OS CSPRNG.
pub(crate) fn random_uuid_v4() -> PortResult<String> {
    let mut b = random_bytes::<16>()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0],
        b[1],
        b[2],
        b[3],
        b[4],
        b[5],
        b[6],
        b[7],
        b[8],
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15]
    ))
}

/// Returns `true` when `raw` is exactly 64 lowercase hexadecimal ASCII characters.
pub(crate) fn is_lowercase_hex_64(raw: &str) -> bool {
    raw.len() == 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

/// Returns `true` when `raw` is a 64-char ASCII hex string (either case).
pub(crate) fn is_hex_64(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Decodes a hex string into a fixed-length byte array `N`.
pub(crate) fn decode_hex_fixed<const N: usize>(raw: &str, field: &str) -> PortResult<[u8; N]> {
    let bytes = hex::decode(raw.trim()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} invalid hex: {e}"),
        )
    })?;
    bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must decode to {N} bytes"),
        )
    })
}

/// Returns `true` when `err` represents an optimistic CAS precondition failure.
pub(crate) fn is_precondition_failed(err: &ClientError) -> bool {
    matches!(err, ClientError::Rpc(RepoError::PreconditionFailed { .. }))
}
