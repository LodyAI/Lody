use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};

/// Canonical protocol identifier for capability negotiation.
pub const APP_PROTOCOL_NAME: &str = "lody-app-protocol";

/// Current major wire version of `lody-app-protocol`.
pub const APP_PROTOCOL_VERSION: u32 = 1;

/// JSON-RPC method name for step 1 of the mandatory handshake.
pub const METHOD_INITIALIZE: &str = "initialize";

/// Canonical JSON-RPC method name for step 3 of the mandatory handshake.
pub const METHOD_INITIALIZED: &str = "initialized";

/// Legacy alias accepted for step 3 of the mandatory handshake.
pub const METHOD_INITIALIZED_LEGACY: &str = "notifications/initialized";

/// Peer role declared during the mandatory 3-step handshake and immutably bound
/// to the connection for its entire lifetime.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientRole {
    DesktopHost,
    UiClient,
    AgentRunner,
}

impl ClientRole {
    /// Stable snake_case wire label for the role.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DesktopHost => "desktop_host",
            Self::UiClient => "ui_client",
            Self::AgentRunner => "agent_runner",
        }
    }
}

/// Optional session/turn scope bound to an `AgentRunner` via `invocation_token`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerInvocationScope {
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

/// Step 1 (client -> server): declares protocol version, peer role, credential token,
/// instance identifier, and capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    pub protocol_version: u32,
    #[serde(alias = "clientRole")]
    pub role: ClientRole,
    pub token: String,
    pub client_instance_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invocation_token: Option<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_version: Option<String>,
    /// Optional previous `assigned_connection_id` for lossless `seq_id`/`ack_id` reconnect replay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_connection_id: Option<String>,
    /// Optional last processed `seq_id` acknowledged by the client upon reconnect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ack_id: Option<u32>,
}

/// Backwards-compatible type alias for [`InitializeParams`].
pub type InitializeRequest = InitializeParams;

/// Step 2 (server -> client): confirms negotiated protocol version, bound role,
/// server connection epoch, and capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    pub protocol_version: u32,
    pub server_name: String,
    pub server_version: String,
    /// Stable across reconnects to the same managed Desktop Next process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_instance_id: Option<String>,
    pub role: ClientRole,
    pub connection_epoch: u64,
    pub assigned_connection_id: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_scope: Option<RunnerInvocationScope>,
    /// `true` when this connection successfully resumed an existing replay slot.
    #[serde(default)]
    pub resumed: bool,
    /// Number of unacknowledged frames queued for replay right after `initialized`.
    #[serde(default)]
    pub replayed_frames: u32,
}

/// Step 3 (client -> server notification): completes the mandatory 3-step handshake.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializedNotification {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    #[serde(default, alias = "clientRole", skip_serializing_if = "Option::is_none")]
    pub role: Option<ClientRole>,
}

impl InitializedNotification {
    /// Creates an explicit `initialized` notification matching the negotiated parameters.
    pub fn new(protocol_version: u32, role: ClientRole) -> Self {
        Self {
            protocol_version: Some(protocol_version),
            role: Some(role),
        }
    }
}

/// Lifecycle phases of the mandatory 3-step connection handshake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandshakePhase {
    AwaitingInitialize,
    AwaitingInitialized {
        protocol_version: u32,
        role: ClientRole,
        connection_epoch: u64,
        client_instance_id: String,
    },
    Ready {
        protocol_version: u32,
        role: ClientRole,
        connection_epoch: u64,
        client_instance_id: String,
    },
}

/// Server-supplied context used to construct [`InitializeResult`] during step 1->2.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerHandshakeInfo {
    pub server_name: String,
    pub server_version: String,
    pub connection_epoch: u64,
    pub assigned_connection_id: String,
    pub capabilities: Vec<String>,
    pub bound_scope: Option<RunnerInvocationScope>,
}

/// State machine enforcing `initialize` -> `InitializeResult` -> `initialized`
/// before any business RPC or binary frame is accepted.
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
    pub fn phase(&self) -> &HandshakePhase {
        &self.phase
    }

    /// Returns `true` only after step 3 (`initialized`) completes.
    pub fn is_ready(&self) -> bool {
        matches!(self.phase, HandshakePhase::Ready { .. })
    }

    /// Returns the immutably bound [`ClientRole`] once handshake completes.
    pub fn bound_role(&self) -> Option<ClientRole> {
        match &self.phase {
            HandshakePhase::Ready { role, .. } => Some(*role),
            HandshakePhase::AwaitingInitialize | HandshakePhase::AwaitingInitialized { .. } => None,
        }
    }

    /// Returns the bound connection epoch once `initialize` has been accepted.
    pub fn connection_epoch(&self) -> Option<u64> {
        match &self.phase {
            HandshakePhase::AwaitingInitialize => None,
            HandshakePhase::AwaitingInitialized {
                connection_epoch, ..
            }
            | HandshakePhase::Ready {
                connection_epoch, ..
            } => Some(*connection_epoch),
        }
    }

    /// Ensures the 3-step handshake has completed and returns the bound [`ClientRole`].
    pub fn require_ready(&self) -> PortResult<ClientRole> {
        match &self.phase {
            HandshakePhase::Ready { role, .. } => Ok(*role),
            HandshakePhase::AwaitingInitialize | HandshakePhase::AwaitingInitialized { .. } => {
                Err(PortError::new(
                    PortErrorKind::Conflict,
                    "connection handshake incomplete; complete initialize -> initialized first",
                ))
            }
        }
    }

    /// Processes step 1 (`initialize`) and produces step 2 (`InitializeResult`).
    ///
    /// Note: Authentication of `req.token` is performed by the transport server
    /// before/alongside calling this transition; failed auth must close the
    /// transport without issuing an [`InitializeResult`].
    pub fn accept_initialize(
        &mut self,
        req: &InitializeParams,
        info: ServerHandshakeInfo,
    ) -> PortResult<InitializeResult> {
        if !matches!(self.phase, HandshakePhase::AwaitingInitialize) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "initialize may only be sent once per connection",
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
        let instance_id = req.client_instance_id.trim();
        if instance_id.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "clientInstanceId must not be empty",
            ));
        }
        self.phase = HandshakePhase::AwaitingInitialized {
            protocol_version: req.protocol_version,
            role: req.role,
            connection_epoch: info.connection_epoch,
            client_instance_id: instance_id.to_string(),
        };
        Ok(InitializeResult {
            protocol_version: APP_PROTOCOL_VERSION,
            server_name: info.server_name,
            server_version: info.server_version,
            server_instance_id: None,
            role: req.role,
            connection_epoch: info.connection_epoch,
            assigned_connection_id: info.assigned_connection_id,
            capabilities: info.capabilities,
            bound_scope: info.bound_scope,
            resumed: false,
            replayed_frames: 0,
        })
    }

    /// Processes step 3 (`initialized`) to transition into [`HandshakePhase::Ready`].
    pub fn accept_initialized(&mut self, note: &InitializedNotification) -> PortResult<ClientRole> {
        let HandshakePhase::AwaitingInitialized {
            protocol_version,
            role,
            connection_epoch,
            client_instance_id,
        } = &self.phase
        else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "initialized notification requires a prior initialize response",
            ));
        };
        if let Some(note_ver) = note.protocol_version
            && note_ver != *protocol_version
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "initialized protocolVersion mismatch with negotiated parameters",
            ));
        }
        if let Some(note_role) = note.role
            && note_role != *role
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "initialized role mismatch with negotiated parameters",
            ));
        }
        let bound_role = *role;
        self.phase = HandshakePhase::Ready {
            protocol_version: *protocol_version,
            role: bound_role,
            connection_epoch: *connection_epoch,
            client_instance_id: client_instance_id.clone(),
        };
        Ok(bound_role)
    }
}
