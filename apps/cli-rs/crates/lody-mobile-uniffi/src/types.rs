//! Strongly typed UniFFI records, enums, and error definitions for the
//! high-frequency core mobile ABI (decision 2A).

use lody_client::{
    CatalogEvent, ClientEvent, ClientEventKind, ClientStatus, E2EE_REASON_AWAITING_APPROVAL,
    E2EE_REASON_PAIRING, E2EE_REASON_UPGRADE_REQUIRED, E2eeState, SessionEvent,
};
use lody_ports::{ErrorCode, PortError, PortErrorKind, WorkspaceSecurityMode};
use std::fmt;

/// Stable UniFFI error surfaced across Swift and Kotlin bindings.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Error)]
pub enum MobileClientError {
    Failed { code: String, message: String },
}

impl MobileClientError {
    /// Constructs an explicit [`MobileClientError`] with a machine-readable `code`.
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Failed {
            code: code.into(),
            message: message.into(),
        }
    }

    /// Constructs an `invalid_input` error.
    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidInput.as_str(), message)
    }

    /// Constructs a `conflict` error for invalid lifecycle transitions.
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Conflict.as_str(), message)
    }

    /// Constructs a `not_found` error for missing external doc handles or resources.
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound.as_str(), message)
    }

    /// Constructs an `internal` error.
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal.as_str(), message)
    }
}

impl fmt::Display for MobileClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Failed { code, message } => write!(f, "{code}: {message}"),
        }
    }
}

impl std::error::Error for MobileClientError {}

impl From<PortError> for MobileClientError {
    fn from(err: PortError) -> Self {
        Self::Failed {
            code: err.code.as_str().to_string(),
            message: err.message,
        }
    }
}

impl From<serde_json::Error> for MobileClientError {
    fn from(err: serde_json::Error) -> Self {
        Self::invalid_input(format!("invalid JSON payload: {err}"))
    }
}

impl From<MobileClientError> for PortError {
    fn from(err: MobileClientError) -> Self {
        match err {
            MobileClientError::Failed { code, message } => {
                let error_code = match code.as_str() {
                    "invalid_input" => ErrorCode::InvalidInput,
                    "unauthorized" => ErrorCode::Unauthorized,
                    "forbidden" => ErrorCode::Forbidden,
                    "machine_id_mismatch" => ErrorCode::MachineIdMismatch,
                    "not_found" => ErrorCode::NotFound,
                    "conflict" => ErrorCode::Conflict,
                    "session_archived" => ErrorCode::SessionArchived,
                    "capability_unavailable" => ErrorCode::CapabilityUnavailable,
                    "entitlement_read_only" => ErrorCode::EntitlementReadOnly,
                    "timeout" => ErrorCode::Timeout,
                    "upstream_unavailable" => ErrorCode::UpstreamUnavailable,
                    "rate_limited" => ErrorCode::RateLimited,
                    _ => ErrorCode::Internal,
                };
                if error_code == ErrorCode::Internal && code != ErrorCode::Internal.as_str() {
                    PortError::new(PortErrorKind::Internal, format!("{code}: {message}"))
                } else {
                    PortError::with_code(error_code, message)
                }
            }
        }
    }
}

/// Configuration record passed from native mobile shells when creating a client handle.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileClientConfig {
    pub server_id: String,
    pub base_data_dir: String,
    #[uniffi(default = None)]
    pub initial_workspace_id: Option<String>,
    #[uniffi(default = false)]
    pub read_only_offline: bool,
}

/// Overall lifecycle and connectivity status of the mobile client facade.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileClientStatus {
    Stopped,
    Starting,
    Ready { active_workspace: Option<String> },
    Suspended,
    Degraded { reason: String },
}

impl From<ClientStatus> for MobileClientStatus {
    fn from(status: ClientStatus) -> Self {
        match status {
            ClientStatus::Stopped => Self::Stopped,
            ClientStatus::Starting => Self::Starting,
            ClientStatus::Ready { active_workspace } => Self::Ready {
                active_workspace: active_workspace.map(|w| w.0),
            },
            ClientStatus::Degraded { reason } => Self::Degraded { reason },
        }
    }
}

/// Workspace security mode exposed to mobile catalog projections.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileWorkspaceSecurityMode {
    Unknown,
    Plaintext,
    Encrypted { genesis_hash: String },
}

impl From<WorkspaceSecurityMode> for MobileWorkspaceSecurityMode {
    fn from(mode: WorkspaceSecurityMode) -> Self {
        match mode {
            WorkspaceSecurityMode::Unknown => Self::Unknown,
            WorkspaceSecurityMode::Plaintext => Self::Plaintext,
            WorkspaceSecurityMode::Encrypted { genesis_hash } => Self::Encrypted { genesis_hash },
        }
    }
}

impl From<MobileWorkspaceSecurityMode> for WorkspaceSecurityMode {
    fn from(mode: MobileWorkspaceSecurityMode) -> Self {
        match mode {
            MobileWorkspaceSecurityMode::Unknown => Self::Unknown,
            MobileWorkspaceSecurityMode::Plaintext => Self::Plaintext,
            MobileWorkspaceSecurityMode::Encrypted { genesis_hash } => {
                Self::Encrypted { genesis_hash }
            }
        }
    }
}

/// Encrypted workspace lock, pairing, approval, and upgrade-blocking state.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileE2eeState {
    Locked {
        workspace_id: String,
    },
    Unlocked {
        workspace_id: String,
        genesis_hash: String,
    },
    Pairing {
        workspace_id: String,
        lookup_id: Option<String>,
    },
    PendingApproval {
        workspace_id: String,
        request_id: Option<String>,
    },
    UpgradeBlocked {
        workspace_id: String,
        required_at_ms: Option<u64>,
        reason: String,
    },
    PinRejected {
        workspace_id: String,
        reason: String,
    },
}

impl From<E2eeState> for MobileE2eeState {
    fn from(state: E2eeState) -> Self {
        match state {
            E2eeState::Locked { workspace_id } => Self::Locked {
                workspace_id: workspace_id.0,
            },
            E2eeState::Unlocked {
                workspace_id,
                genesis_hash,
            } => Self::Unlocked {
                workspace_id: workspace_id.0,
                genesis_hash,
            },
            E2eeState::PinRejected {
                workspace_id,
                reason,
            } => {
                if let Some(detail) = reason.strip_prefix(E2EE_REASON_UPGRADE_REQUIRED) {
                    Self::UpgradeBlocked {
                        workspace_id: workspace_id.0,
                        required_at_ms: None,
                        reason: detail.to_string(),
                    }
                } else if let Some(lookup) = reason.strip_prefix(E2EE_REASON_PAIRING) {
                    Self::Pairing {
                        workspace_id: workspace_id.0,
                        lookup_id: (!lookup.trim().is_empty()).then(|| lookup.to_string()),
                    }
                } else if let Some(req) = reason.strip_prefix(E2EE_REASON_AWAITING_APPROVAL) {
                    Self::PendingApproval {
                        workspace_id: workspace_id.0,
                        request_id: (!req.trim().is_empty()).then(|| req.to_string()),
                    }
                } else {
                    Self::PinRejected {
                        workspace_id: workspace_id.0,
                        reason,
                    }
                }
            }
        }
    }
}

/// High-frequency catalog mutation event pushed to mobile shells.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileCatalogEvent {
    WorkspaceAttached {
        workspace_id: String,
        security_mode: MobileWorkspaceSecurityMode,
    },
    WorkspaceDetached {
        workspace_id: String,
    },
    SessionListUpdated {
        workspace_id: String,
    },
}

impl From<CatalogEvent> for MobileCatalogEvent {
    fn from(event: CatalogEvent) -> Self {
        match event {
            CatalogEvent::WorkspaceAttached {
                workspace_id,
                security_mode,
            } => Self::WorkspaceAttached {
                workspace_id: workspace_id.0,
                security_mode: security_mode.into(),
            },
            CatalogEvent::WorkspaceDetached { workspace_id } => Self::WorkspaceDetached {
                workspace_id: workspace_id.0,
            },
            CatalogEvent::SessionListUpdated { workspace_id } => Self::SessionListUpdated {
                workspace_id: workspace_id.0,
            },
        }
    }
}

/// High-frequency session activity or history update pushed to mobile shells.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileSessionEvent {
    ActivityChanged {
        workspace_id: String,
        session_id: String,
        state: String,
    },
    HistoryAppended {
        workspace_id: String,
        session_id: String,
        revision: u64,
    },
}

impl From<SessionEvent> for MobileSessionEvent {
    fn from(event: SessionEvent) -> Self {
        match event {
            SessionEvent::ActivityChanged {
                workspace_id,
                session_id,
                state,
            } => Self::ActivityChanged {
                workspace_id: workspace_id.0,
                session_id: session_id.0,
                state,
            },
            SessionEvent::HistoryAppended {
                workspace_id,
                session_id,
                revision,
            } => Self::HistoryAppended {
                workspace_id: workspace_id.0,
                session_id: session_id.0,
                revision,
            },
        }
    }
}

/// Typed body of a [`MobileClientEvent`].
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum MobileClientEventKind {
    Catalog { event: MobileCatalogEvent },
    Session { event: MobileSessionEvent },
    E2ee { state: MobileE2eeState },
    Status { status: MobileClientStatus },
}

impl From<ClientEventKind> for MobileClientEventKind {
    fn from(kind: ClientEventKind) -> Self {
        match kind {
            ClientEventKind::Catalog(event) => Self::Catalog {
                event: event.into(),
            },
            ClientEventKind::Session(event) => Self::Session {
                event: event.into(),
            },
            ClientEventKind::E2ee(state) => Self::E2ee {
                state: state.into(),
            },
            ClientEventKind::Status(status) => Self::Status {
                status: status.into(),
            },
        }
    }
}

/// Strictly ordered core event envelope emitted to [`crate::MobileEventListener`].
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileClientEvent {
    /// Strictly monotonically increasing per-client sequence number.
    pub seq: u64,
    pub timestamp_ms: u64,
    pub kind: MobileClientEventKind,
}

impl From<ClientEvent> for MobileClientEvent {
    fn from(event: ClientEvent) -> Self {
        Self {
            seq: event.seq,
            timestamp_ms: event.timestamp_ms.as_u64(),
            kind: event.kind.into(),
        }
    }
}

/// Result returned when opening an external Today `LoroDoc` bridge handle.
///
/// Snapshot payloads cross FFI strictly as raw `Vec<u8>` bytes (never base64 or JSON).
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileOpenedDoc {
    pub handle_id: String,
    pub workspace_id: String,
    pub doc_id: String,
    pub snapshot_bytes: Vec<u8>,
}

/// Raw-bytes incremental CRDT update frame pushed for an open external Today `LoroDoc`.
///
/// Update payloads cross FFI strictly as raw `Vec<u8>` bytes (never base64 or JSON).
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileExternalDocUpdate {
    pub handle_id: String,
    pub workspace_id: String,
    pub doc_id: String,
    pub seq: u64,
    pub update_bytes: Vec<u8>,
}
