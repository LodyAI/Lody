#![forbid(unsafe_code)]

//! Single source of truth for the bidirectional Lody app-server JSON-RPC 2.0
//! wire protocol, client role identification, and mandatory 3-step handshake.

use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Canonical protocol identifier for capability negotiation.
pub const APP_PROTOCOL_NAME: &str = "lody-app-protocol";

/// Current major wire version of `lody-app-protocol`.
pub const APP_PROTOCOL_VERSION: u32 = 1;

/// Standard JSON-RPC protocol tag.
pub const JSONRPC_VERSION: &str = "2.0";

/// JSON-RPC method name for step 1 of the mandatory handshake.
pub const METHOD_INITIALIZE: &str = "initialize";

/// JSON-RPC method name for step 3 of the mandatory handshake.
pub const METHOD_INITIALIZED: &str = "notifications/initialized";

/// Peer role declared during the mandatory 3-step handshake.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientRole {
    DesktopHost,
    UiClient,
    AgentRunner,
}

/// Step 1 (client -> server): declares peer role, protocol version, and capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeRequest {
    pub protocol_version: u32,
    pub client_role: ClientRole,
    pub client_name: String,
    pub client_version: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

/// Step 2 (server -> client): confirms negotiated protocol version and server capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    pub protocol_version: u32,
    pub server_name: String,
    pub server_version: String,
    pub assigned_connection_id: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

/// Step 3 (client -> server notification): completes the mandatory 3-step handshake.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializedNotification {
    pub protocol_version: u32,
    pub client_role: ClientRole,
}

/// Lifecycle phases of the mandatory 3-step connection handshake.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandshakePhase {
    AwaitingInitialize,
    AwaitingInitialized {
        protocol_version: u32,
        client_role: ClientRole,
    },
    Ready {
        protocol_version: u32,
        client_role: ClientRole,
    },
}

/// Minimal state guard enforcing `InitializeRequest` -> `InitializeResult` -> `InitializedNotification`.
#[derive(Debug, Clone)]
pub struct HandshakeState {
    phase: HandshakePhase,
}

impl Default for HandshakeState {
    fn default() -> Self {
        Self::new()
    }
}

impl HandshakeState {
    /// Creates a new handshake state awaiting step 1 (`initialize`).
    pub fn new() -> Self {
        Self {
            phase: HandshakePhase::AwaitingInitialize,
        }
    }

    /// Returns the current handshake phase.
    pub fn phase(&self) -> HandshakePhase {
        self.phase
    }

    /// Returns `true` only after step 3 (`InitializedNotification`) completes.
    pub fn is_ready(&self) -> bool {
        matches!(self.phase, HandshakePhase::Ready { .. })
    }

    /// Processes step 1 (`InitializeRequest`) and produces step 2 (`InitializeResult`).
    pub fn accept_initialize(
        &mut self,
        req: &InitializeRequest,
        server_name: impl Into<String>,
        server_version: impl Into<String>,
        assigned_connection_id: impl Into<String>,
        capabilities: Vec<String>,
    ) -> PortResult<InitializeResult> {
        if !matches!(self.phase, HandshakePhase::AwaitingInitialize) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "initialize may only be sent once before handshake completion",
            ));
        }
        if req.protocol_version != APP_PROTOCOL_VERSION {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "unsupported protocol_version {}, expected {APP_PROTOCOL_VERSION}",
                    req.protocol_version
                ),
            ));
        }
        self.phase = HandshakePhase::AwaitingInitialized {
            protocol_version: req.protocol_version,
            client_role: req.client_role,
        };
        Ok(InitializeResult {
            protocol_version: APP_PROTOCOL_VERSION,
            server_name: server_name.into(),
            server_version: server_version.into(),
            assigned_connection_id: assigned_connection_id.into(),
            capabilities,
        })
    }

    /// Processes step 3 (`InitializedNotification`) to transition to [`HandshakePhase::Ready`].
    pub fn accept_initialized(&mut self, note: &InitializedNotification) -> PortResult<()> {
        let HandshakePhase::AwaitingInitialized {
            protocol_version,
            client_role,
        } = self.phase
        else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "notifications/initialized requires a prior initialize response",
            ));
        };
        if note.protocol_version != protocol_version || note.client_role != client_role {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "notifications/initialized mismatch with negotiated initialize parameters",
            ));
        }
        self.phase = HandshakePhase::Ready {
            protocol_version,
            client_role,
        };
        Ok(())
    }
}

/// JSON-RPC 2.0 request correlation identifier.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handshake_requires_three_steps_and_matching_version() {
        let mut hs = HandshakeState::new();
        assert!(!hs.is_ready());

        // Step 3 cannot precede step 1.
        let premature = InitializedNotification {
            protocol_version: APP_PROTOCOL_VERSION,
            client_role: ClientRole::UiClient,
        };
        assert!(hs.accept_initialized(&premature).is_err());

        // Unsupported protocol version is rejected.
        let bad_req = InitializeRequest {
            protocol_version: APP_PROTOCOL_VERSION + 99,
            client_role: ClientRole::DesktopHost,
            client_name: "electron".to_string(),
            client_version: "1.0.0".to_string(),
            capabilities: vec![],
        };
        assert!(
            hs.accept_initialize(&bad_req, "lody-app-server", "0.1.0", "conn-1", vec![])
                .is_err()
        );

        let req = InitializeRequest {
            protocol_version: APP_PROTOCOL_VERSION,
            client_role: ClientRole::DesktopHost,
            client_name: "electron".to_string(),
            client_version: "1.0.0".to_string(),
            capabilities: vec!["ws-uds".to_string()],
        };
        let res = hs
            .accept_initialize(&req, "lody-app-server", "0.1.0", "conn-1", vec![])
            .expect("step 1->2");
        assert_eq!(res.protocol_version, APP_PROTOCOL_VERSION);
        assert!(!hs.is_ready());

        // Duplicate initialize is rejected.
        assert!(
            hs.accept_initialize(&req, "lody-app-server", "0.1.0", "conn-2", vec![])
                .is_err()
        );

        // Role mismatch on step 3 is rejected.
        let wrong_role = InitializedNotification {
            protocol_version: APP_PROTOCOL_VERSION,
            client_role: ClientRole::AgentRunner,
        };
        assert!(hs.accept_initialized(&wrong_role).is_err());

        let done = InitializedNotification {
            protocol_version: APP_PROTOCOL_VERSION,
            client_role: ClientRole::DesktopHost,
        };
        hs.accept_initialized(&done).expect("step 3 completes");
        assert!(hs.is_ready());
    }

    #[test]
    fn jsonrpc_frames_roundtrip() {
        let req = JsonRpcFrame::Request(JsonRpcRequest::new(
            RequestId::Number(1),
            METHOD_INITIALIZE,
            Some(serde_json::json!({ "protocolVersion": APP_PROTOCOL_VERSION })),
        ));
        let json = serde_json::to_string(&req).expect("serialize request");
        let parsed: JsonRpcFrame = serde_json::from_str(&json).expect("deserialize request");
        assert_eq!(parsed, req);

        let resp = JsonRpcFrame::Response(JsonRpcResponse::ok(
            RequestId::String("r-1".to_string()),
            serde_json::json!({ "ok": true }),
        ));
        let json = serde_json::to_string(&resp).expect("serialize response");
        let parsed: JsonRpcFrame = serde_json::from_str(&json).expect("deserialize response");
        assert_eq!(parsed, resp);

        let note = JsonRpcFrame::Notification(JsonRpcNotification::new(METHOD_INITIALIZED, None));
        let json = serde_json::to_string(&note).expect("serialize notification");
        let parsed: JsonRpcFrame = serde_json::from_str(&json).expect("deserialize notification");
        assert_eq!(parsed, note);
    }
}
