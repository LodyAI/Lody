use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Standard JSON-RPC protocol tag.
pub const JSONRPC_VERSION: &str = "2.0";

/// JSON-RPC 2.0 standard and Lody application-server error codes.
pub mod error_codes {
    pub const PARSE_ERROR: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL_ERROR: i64 = -32603;

    /// Business request sent before completing the 3-step handshake.
    pub const NOT_INITIALIZED: i64 = -32000;
    /// Connection outbound queue budget exceeded or server overloaded (fail-fast backpressure).
    pub const BUSY: i64 = -32001;
    /// Caller's bound [`crate::ClientRole`] or scope is forbidden from calling this method.
    pub const FORBIDDEN: i64 = -32002;
    /// Reverse Server→Client or backend operation timed out.
    pub const TIMEOUT: i64 = -32003;
    /// State conflict (e.g., duplicate initialize or epoch preemption).
    pub const CONFLICT: i64 = -32004;
    /// Required capability or target peer (e.g. `DesktopHost`) is currently unavailable.
    pub const UNAVAILABLE: i64 = -32005;
    /// Authentication failure (must remain opaque during handshake).
    pub const UNAUTHORIZED: i64 = -32006;
    /// Single logical message exceeds the non-retryable 16 MiB wire budget.
    pub const PAYLOAD_TOO_LARGE: i64 = -32007;
    /// Requested resource (workspace, session, file, endpoint, etc.) was not found.
    pub const NOT_FOUND: i64 = -32008;
    /// Pending read or wait was explicitly cancelled by the caller.
    pub const CANCELLED: i64 = -32009;
}

/// JSON-RPC 2.0 request correlation identifier.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RequestId {
    Number(i64),
    String(String),
}

/// JSON-RPC 2.0 request frame expecting a correlated [`JsonRpcResponse`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: RequestId,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl JsonRpcRequest {
    /// Constructs a JSON-RPC 2.0 request frame.
    pub fn new(id: RequestId, method: impl Into<String>, params: Option<Value>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            method: method.into(),
            params,
        }
    }
}

/// JSON-RPC 2.0 notification frame (no `id`, no response expected).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcNotification {
    pub jsonrpc: String,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

impl JsonRpcNotification {
    /// Constructs a JSON-RPC 2.0 notification frame.
    pub fn new(method: impl Into<String>, params: Option<Value>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            method: method.into(),
            params,
        }
    }
}

/// JSON-RPC 2.0 structured error payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// JSON-RPC 2.0 response frame carrying either `result` or `error`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: RequestId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

impl JsonRpcResponse {
    /// Constructs a successful JSON-RPC 2.0 response frame.
    pub fn ok(id: RequestId, result: Value) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            result: Some(result),
            error: None,
        }
    }

    /// Constructs an error JSON-RPC 2.0 response frame.
    pub fn err(id: RequestId, code: i64, message: impl Into<String>, data: Option<Value>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data,
            }),
        }
    }
}

/// Bidirectional JSON-RPC 2.0 wire frame exchanged after transport framing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcFrame {
    Request(JsonRpcRequest),
    Response(JsonRpcResponse),
    Notification(JsonRpcNotification),
}
