//! Shared internal utilities for `lody-client` RPC decoding, hex/CSPRNG helpers,
//! and verified-mode guarded [`Namespace`] opening.

use crate::e2ee::{ClientE2eeEngine, VerifiedNamespaceEncryption};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::{Namespace, RepoClient};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::sync::Arc;

/// Generates `N` cryptographically secure random bytes via `getrandom`.
pub(crate) fn random_bytes<const N: usize>() -> PortResult<[u8; N]> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("CSPRNG unavailable: {e}"),
        )
    })?;
    Ok(buf)
}

/// Generates a random RFC-4122 UUIDv4 string using the OS CSPRNG.
pub(crate) fn random_uuid_v4() -> PortResult<String> {
    let mut b = random_bytes::<16>()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        u32::from_be_bytes([b[0], b[1], b[2], b[3]]),
        u16::from_be_bytes([b[4], b[5]]),
        u16::from_be_bytes([b[6], b[7]]),
        u16::from_be_bytes([b[8], b[9]]),
        u64::from_be_bytes([0, 0, b[10], b[11], b[12], b[13], b[14], b[15]]),
    ))
}

/// Returns `true` when `raw` is exactly 64 lowercase hexadecimal characters.
pub(crate) fn is_lowercase_hex_64(raw: &str) -> bool {
    raw.len() == 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

/// Returns `true` when `raw` is exactly 64 ASCII hexadecimal characters.
pub(crate) fn is_hex_64(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Decodes a 64-hex string into 32 bytes with a contextual `InvalidInput` error.
pub(crate) fn decode_hex_32(raw: &str, field: &str) -> PortResult<[u8; 32]> {
    let bytes = hex::decode(raw.trim()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} invalid hex: {e}"),
        )
    })?;
    bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must decode to 32 bytes"),
        )
    })
}

/// Decodes a 32-hex string into 16 bytes with a contextual `InvalidInput` error.
pub(crate) fn decode_hex_16(raw: &str, field: &str) -> PortResult<[u8; 16]> {
    let bytes = hex::decode(raw.trim()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} invalid hex: {e}"),
        )
    })?;
    bytes.try_into().map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("{field} must decode to 16 bytes"),
        )
    })
}

/// Extracts a trimmed, non-empty string field from a JSON object payload.
pub(crate) fn require_str<'a>(payload: &'a Value, key: &str) -> PortResult<&'a str> {
    optional_str(payload, key).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("payload.{key} must be a non-empty string"),
        )
    })
}

/// Extracts an optional trimmed, non-empty string field from a JSON object payload.
pub(crate) fn optional_str<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Decodes typed JSON-RPC parameters with canonical `invalid_params: <method>` diagnostics.
pub(crate) fn decode_params<T: DeserializeOwned>(method: &str, params: Value) -> PortResult<T> {
    serde_json::from_value(params).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid_params: {method}: {err}"),
        )
    })
}

/// Encodes a typed JSON-RPC result into a [`Value`].
pub(crate) fn encode_result<T: Serialize>(method: &str, value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("serialize {method} result: {err}"),
            err,
        )
    })
}

/// Opens a [`Namespace`] strictly gated by [`VerifiedNamespaceEncryption`] for `security_mode`.
pub(crate) fn open_guarded_namespace(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    security_mode: &WorkspaceSecurityMode,
    remote_id: Option<String>,
) -> PortResult<Namespace> {
    let config = VerifiedNamespaceEncryption::from_security_mode(workspace_id, security_mode)?
        .into_namespace_config(remote_id);
    Ok(repo_client.namespace(&workspace_id.0, config))
}

/// Opens a [`Namespace`] gated by an optional [`ClientE2eeEngine`] (failing closed when
/// unverified unless `allow_unattached_plaintext` is explicitly set).
pub(crate) fn open_guarded_namespace_for_engine(
    repo_client: &RepoClient,
    e2ee_engine: Option<&Arc<dyn ClientE2eeEngine>>,
    workspace_id: &WorkspaceId,
    remote_id: Option<String>,
    allow_unattached_plaintext: bool,
) -> PortResult<Namespace> {
    match e2ee_engine {
        Some(engine) => {
            let mode = engine.workspace_security_mode(workspace_id);
            open_guarded_namespace(repo_client, workspace_id, &mode, remote_id)
        }
        None if allow_unattached_plaintext => {
            let config = VerifiedNamespaceEncryption::Plaintext.into_namespace_config(remote_id);
            Ok(repo_client.namespace(&workspace_id.0, config))
        }
        None => Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "workspace '{}' security mode is unverified (no E2EE engine); access blocked",
                workspace_id.0
            ),
        )),
    }
}

/// Inserts `value` under `key` in a JSON object, failing explicitly with `Internal` if `target`
/// is not an object.
pub(crate) fn json_set(
    target: &mut serde_json::Value,
    key: &str,
    value: serde_json::Value,
) -> PortResult<()> {
    let Some(obj) = target.as_object_mut() else {
        lody_telemetry::tracing::error!(key, "attempted to set field on non-object JSON value");
        return Err(PortError::new(
            PortErrorKind::Internal,
            "expected JSON object",
        ));
    };
    obj.insert(key.to_owned(), value);
    Ok(())
}

/// Returns `value[key]`, or `&Value::Null` when missing or non-object (panic-free `Index<&str>`).
pub(crate) fn json_get<'a>(value: &'a serde_json::Value, key: &str) -> &'a serde_json::Value {
    value.get(key).unwrap_or(&serde_json::Value::Null)
}

/// Returns `value[key].as_str()` without panicking.
pub(crate) fn json_str<'a>(value: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(serde_json::Value::as_str)
}
