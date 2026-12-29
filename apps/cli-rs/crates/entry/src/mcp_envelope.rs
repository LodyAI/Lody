//! Shared MCP `tools/call` result envelopes for the entry-side Lody tool handlers.

use lody_app::{McpErrorEnvelope, McpStructuredError, PortError, PortErrorKind};
use serde::Serialize;
use serde_json::{Value, json};

/// Wraps raw text as a single MCP text content block.
pub(crate) fn mcp_raw_text_result(text: String, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error,
    })
}

/// Serializes `payload` as JSON text inside an MCP text content block.
pub(crate) fn mcp_envelope_result<T: Serialize + ?Sized>(payload: &T, is_error: bool) -> Value {
    let text = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    mcp_raw_text_result(text, is_error)
}

/// Builds the `{ ok: false, error: { code, message, retryable } }` MCP error result.
pub(crate) fn mcp_structured_error_result(
    code: &str,
    message: impl Into<String>,
    retryable: bool,
) -> Value {
    mcp_envelope_result(
        &McpErrorEnvelope::from_error(McpStructuredError::new(code, message, retryable)),
        true,
    )
}

/// Maps a [`PortError`] to an MCP error result; only unavailable-class errors are retryable.
pub(crate) fn port_error_to_mcp_result(err: &PortError) -> Value {
    let (code, retryable) = match err.kind {
        PortErrorKind::Unauthorized | PortErrorKind::Forbidden => ("FORBIDDEN", false),
        PortErrorKind::NotFound => ("NOT_FOUND", false),
        PortErrorKind::Conflict => ("CONFLICT", false),
        PortErrorKind::InvalidInput => ("INVALID_INPUT", false),
        PortErrorKind::Unavailable
        | PortErrorKind::CapabilityUnavailable
        | PortErrorKind::Timeout => (crate::error_map::mcp_tool_error_code(err), true),
        PortErrorKind::EntitlementReadOnly | PortErrorKind::Internal => {
            (crate::error_map::mcp_tool_error_code(err), false)
        }
    };
    mcp_structured_error_result(code, err.message().to_string(), retryable)
}
