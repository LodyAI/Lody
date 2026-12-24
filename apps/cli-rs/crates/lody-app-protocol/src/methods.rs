use crate::frame::WireFrameKind;
use crate::handshake::{
    ClientRole, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_INITIALIZED_LEGACY,
};
use lody_ports::{
    EpochMs, LocalProjectId, MachineId, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    WorkspaceId, WorkspaceSecurityMode,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Method names exclusively handled via Server->Client reverse RPCs to `DesktopHost`.
pub const METHOD_HOST_KEK_WRAP: &str = "host/kek-wrap";
pub const METHOD_HOST_KEK_UNWRAP: &str = "host/kek-unwrap";
pub const METHOD_HOST_PASSKEY_ASSERT: &str = "host/passkey-assert";
pub const METHOD_HOST_RECOVERY_FILE_DIALOG: &str = "host/recovery-file-dialog";
pub const METHOD_HOST_AUTH_TOKEN: &str = "host/auth-token";
pub const METHOD_HOST_PREEMPTED: &str = "host/preempted";

/// `DesktopHost` control-plane methods.
pub const METHOD_PROFILE_SWITCH: &str = "profile/switch";
pub const METHOD_DAEMON_START: &str = "daemon/start";
pub const METHOD_DAEMON_STOP: &str = "daemon/stop";
pub const METHOD_DAEMON_STATUS: &str = "daemon/status";
pub const METHOD_DAEMON_DEBUG_SNAPSHOT: &str = "daemon/debug-snapshot";
pub const METHOD_SERVER_SHUTDOWN: &str = "server/shutdown";
pub const METHOD_UI_MINT_TOKEN: &str = "ui/mint-token";
pub const METHOD_RUNNER_MINT_TOKEN: &str = "runner/mint-token";

/// `UiClient` methods and notifications.
pub const METHOD_CLIENT_EXECUTE: &str = "client/execute";
pub const METHOD_CLIENT_SUBSCRIBE_EVENTS: &str = "client/subscribe-events";
pub const METHOD_CLIENT_UNSUBSCRIBE_EVENTS: &str = "client/unsubscribe-events";
pub const METHOD_CLIENT_EVENT: &str = "client/event";
pub const METHOD_DESKTOP_WORKSPACE_EVENT: &str = "desktop-workspace/event";
pub const METHOD_DOC_BRIDGE_OPEN: &str = "doc-bridge/open";
pub const METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE: &str = "doc-bridge/apply-local-update";
pub const METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES: &str = "doc-bridge/subscribe-updates";
pub const METHOD_DOC_BRIDGE_CLOSE: &str = "doc-bridge/close";
pub const METHOD_DOC_BRIDGE_NEEDS_RESYNC: &str = "doc-bridge/needs-resync";

/// `AgentRunner` methods.
pub const METHOD_MACHINE_RPC: &str = "machine/rpc";
pub const METHOD_MCP_INITIALIZE: &str = "mcp/initialize";
pub const METHOD_MCP_LIST_TOOLS: &str = "mcp/list-tools";
pub const METHOD_MCP_CALL_TOOL: &str = "mcp/call-tool";
pub const METHOD_SESSION_CALL_TOOL: &str = "session/call-tool";
pub const METHOD_FILE_RESOLVE_LOCAL: &str = "file/resolve-local";
pub const METHOD_PREVIEW_ENDPOINT_REPORT: &str = "preview-endpoint/report";
pub const METHOD_PREVIEW_ENDPOINT_STATUS: &str = "preview-endpoint/status";
pub const METHOD_PREVIEW_ENDPOINT_REVOKE: &str = "preview-endpoint/revoke";

/// Host-custody / E2EE-local methods strictly forbidden on app-server UI / AgentRunner surfaces.
pub const METHOD_E2EE_READ_KEK: &str = "e2ee/read-kek";
pub const METHOD_E2EE_UNWRAP_KEK: &str = "e2ee/unwrap-kek";
pub const METHOD_E2EE_WRAP_KEK: &str = "e2ee/wrap-kek";
pub const METHOD_E2EE_EXPORT_PRIVATE_KEY: &str = "e2ee/export-private-key";
pub const METHOD_E2EE_READ_MACHINE_CREDENTIALS: &str = "e2ee/read-machine-credentials";
pub const METHOD_E2EE_PAIR_DEVICE: &str = "e2ee/pair-device";
pub const METHOD_E2EE_RECOVER_VAULT: &str = "e2ee/recover-vault";
pub const METHOD_E2EE_APPROVE_DEVICE: &str = "e2ee/approve-device";

/// Methods strictly forbidden on the `lody-app-server` `UiClient` / `AgentRunner` surfaces
/// (host custody, KEK wrap/unwrap, passkey assertion, device pairing/recovery).
pub const APP_SERVER_UI_FORBIDDEN_METHODS: &[&str] = &[
    METHOD_HOST_KEK_WRAP,
    METHOD_HOST_KEK_UNWRAP,
    METHOD_HOST_PASSKEY_ASSERT,
    METHOD_HOST_RECOVERY_FILE_DIALOG,
    METHOD_HOST_AUTH_TOKEN,
    METHOD_E2EE_READ_KEK,
    METHOD_E2EE_UNWRAP_KEK,
    METHOD_E2EE_WRAP_KEK,
    METHOD_E2EE_EXPORT_PRIVATE_KEY,
    METHOD_E2EE_READ_MACHINE_CREDENTIALS,
    METHOD_E2EE_PAIR_DEVICE,
    METHOD_E2EE_RECOVER_VAULT,
    METHOD_E2EE_APPROVE_DEVICE,
];

/// Wire direction of a protocol method.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MethodDirection {
    ClientToServerRequest,
    ClientToServerNotification,
    ServerToClientRequest,
    ServerToClientNotification,
}

/// Metadata entry describing one JSON-RPC method in the single-source catalog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MethodDescriptor {
    pub method: &'static str,
    pub direction: MethodDirection,
    pub allowed_roles: &'static [ClientRole],
    pub params_type: &'static str,
    pub result_type: Option<&'static str>,
    pub summary: &'static str,
}

/// Complete single-source catalog of JSON-RPC methods in `lody-app-protocol`.
pub const METHOD_CATALOG: &[MethodDescriptor] = &[
    MethodDescriptor {
        method: METHOD_INITIALIZE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[
            ClientRole::DesktopHost,
            ClientRole::UiClient,
            ClientRole::AgentRunner,
        ],
        params_type: "InitializeParams",
        result_type: Some("InitializeResult"),
        summary: "Handshake step 1: negotiate protocol version, bind role, and authenticate.",
    },
    MethodDescriptor {
        method: METHOD_INITIALIZED,
        direction: MethodDirection::ClientToServerNotification,
        allowed_roles: &[
            ClientRole::DesktopHost,
            ClientRole::UiClient,
            ClientRole::AgentRunner,
        ],
        params_type: "InitializedNotification",
        result_type: None,
        summary: "Handshake step 3: confirm readiness and unlock role-scoped RPC dispatch.",
    },
    MethodDescriptor {
        method: METHOD_PROFILE_SWITCH,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "ProfileSwitchParams",
        result_type: Some("ProfileSwitchResult"),
        summary: "Switch active server profile (DesktopHost only).",
    },
    MethodDescriptor {
        method: METHOD_DAEMON_START,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "DaemonStartParams",
        result_type: Some("DaemonStatusResult"),
        summary: "Start or ensure the managed daemon/client runtime (DesktopHost only).",
    },
    MethodDescriptor {
        method: METHOD_DAEMON_STOP,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "DaemonStopParams",
        result_type: Some("DaemonStopResult"),
        summary: "Gracefully drain and stop the managed daemon/client runtime (DesktopHost only).",
    },
    MethodDescriptor {
        method: METHOD_DAEMON_STATUS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "DaemonStatusParams",
        result_type: Some("DaemonStatusResult"),
        summary: "Query current server and daemon runtime status (DesktopHost only).",
    },
    MethodDescriptor {
        method: METHOD_DAEMON_DEBUG_SNAPSHOT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[
            ClientRole::DesktopHost,
            ClientRole::UiClient,
            ClientRole::AgentRunner,
        ],
        params_type: "DaemonDebugSnapshotParams",
        result_type: Some("DaemonDebugSnapshot"),
        summary: "Query read-only, zero-secret daemon diagnostic snapshot across all roles.",
    },
    MethodDescriptor {
        method: METHOD_SERVER_SHUTDOWN,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "ServerShutdownParams",
        result_type: Some("ServerShutdownResult"),
        summary: "Gracefully drain and shut down the app-server process (DesktopHost only).",
    },
    MethodDescriptor {
        method: METHOD_UI_MINT_TOKEN,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "UiMintTokenParams",
        result_type: Some("UiMintTokenResult"),
        summary: "Mint a short-lived opaque ui_token for an Electron Renderer window (DesktopHost only).",
    },
    MethodDescriptor {
        method: METHOD_RUNNER_MINT_TOKEN,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "RunnerMintTokenParams",
        result_type: Some("RunnerMintTokenResult"),
        summary: "Mint a runner_token and optional scoped invocation_token for AgentRunner (DesktopHost only).",
    },
    MethodDescriptor {
        method: METHOD_CLIENT_EXECUTE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ClientExecuteParams",
        result_type: Some("ClientExecuteResult"),
        summary: "Execute a zero-key LodyClientPort command (UiClient only).",
    },
    MethodDescriptor {
        method: METHOD_CLIENT_SUBSCRIBE_EVENTS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ClientSubscribeEventsParams",
        result_type: Some("ClientSubscribeEventsResult"),
        summary: "Subscribe to ordered ClientEvent notifications (UiClient only).",
    },
    MethodDescriptor {
        method: METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ClientUnsubscribeEventsParams",
        result_type: Some("ClientUnsubscribeEventsResult"),
        summary: "Unsubscribe from ClientEvent notifications (UiClient only).",
    },
    MethodDescriptor {
        method: METHOD_DOC_BRIDGE_OPEN,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocBridgeOpenParams",
        result_type: Some("DocBridgeOpenResult"),
        summary: "Open an external CRDT document and emit DocOpenSnapshot Binary frame (UiClient only).",
    },
    MethodDescriptor {
        method: METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocBridgeApplyLocalUpdateParams",
        result_type: Some("DocBridgeApplyLocalUpdateResult"),
        summary: "Acknowledge/register local document update metadata (raw bytes use WireFrameKind::DocLocalUpdate).",
    },
    MethodDescriptor {
        method: METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocBridgeSubscribeParams",
        result_type: Some("DocBridgeSubscribeResult"),
        summary: "Subscribe to DocRemoteUpdate Binary frames for doc_id (UiClient only).",
    },
    MethodDescriptor {
        method: METHOD_DOC_BRIDGE_CLOSE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocBridgeCloseParams",
        result_type: Some("DocBridgeCloseResult"),
        summary: "Close an active external CRDT document bridge subscription (UiClient only).",
    },
    MethodDescriptor {
        method: METHOD_MACHINE_RPC,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "MachineRpcParams",
        result_type: Some("MachineRpcResult"),
        summary: "Execute a machine-scoped RPC without personal identity or E2EE authority (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_MCP_INITIALIZE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "McpInitializeParams",
        result_type: Some("McpInitializeResult"),
        summary: "Initialize MCP session metadata and capabilities for AgentRunner (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_MCP_LIST_TOOLS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "McpListToolsParams",
        result_type: Some("McpListToolsResult"),
        summary: "List available Lody MCP tools for the runner scope (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_MCP_CALL_TOOL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "McpCallToolParams",
        result_type: Some("McpCallToolResult"),
        summary: "Invoke a Lody MCP tool within the runner scope (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_SESSION_CALL_TOOL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "SessionCallToolParams",
        result_type: Some("SessionCallToolResult"),
        summary: "Invoke a session-scoped tool (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_FILE_RESOLVE_LOCAL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "FileResolveLocalParams",
        result_type: Some("FileResolveLocalResult"),
        summary: "Resolve a local workspace/session file path (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_PREVIEW_ENDPOINT_REPORT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "PreviewEndpointReportParams",
        result_type: Some("PreviewEndpointReportResult"),
        summary: "Report a local loopback preview endpoint (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_PREVIEW_ENDPOINT_STATUS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "PreviewEndpointStatusParams",
        result_type: Some("PreviewEndpointStatusResult"),
        summary: "Query active preview endpoints for a session (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_PREVIEW_ENDPOINT_REVOKE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::AgentRunner],
        params_type: "PreviewEndpointRevokeParams",
        result_type: Some("PreviewEndpointRevokeResult"),
        summary: "Revoke a preview endpoint for a session (AgentRunner only).",
    },
    MethodDescriptor {
        method: METHOD_HOST_KEK_WRAP,
        direction: MethodDirection::ServerToClientRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "HostKekWrapParams",
        result_type: Some("HostKekWrapResult"),
        summary: "Server->DesktopHost reverse request to wrap/store a KEK in native custody.",
    },
    MethodDescriptor {
        method: METHOD_HOST_KEK_UNWRAP,
        direction: MethodDirection::ServerToClientRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "HostKekUnwrapParams",
        result_type: Some("HostKekUnwrapResult"),
        summary: "Server->DesktopHost reverse request to unwrap/load a KEK from native custody.",
    },
    MethodDescriptor {
        method: METHOD_HOST_PASSKEY_ASSERT,
        direction: MethodDirection::ServerToClientRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "HostPasskeyAssertParams",
        result_type: Some("HostPasskeyAssertResult"),
        summary: "Server->DesktopHost reverse request for a WebAuthn/Passkey assertion.",
    },
    MethodDescriptor {
        method: METHOD_HOST_RECOVERY_FILE_DIALOG,
        direction: MethodDirection::ServerToClientRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "HostRecoveryFileDialogParams",
        result_type: Some("HostRecoveryFileDialogResult"),
        summary: "Server->DesktopHost reverse request to open a native save/open file dialog for a recovery file.",
    },
    MethodDescriptor {
        method: METHOD_HOST_AUTH_TOKEN,
        direction: MethodDirection::ServerToClientRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "HostAuthTokenParams",
        result_type: Some("HostAuthTokenResult"),
        summary: "Server->DesktopHost reverse request for the active server auth token.",
    },
    MethodDescriptor {
        method: METHOD_HOST_PREEMPTED,
        direction: MethodDirection::ServerToClientNotification,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "HostPreemptedNotification",
        result_type: None,
        summary: "Server->DesktopHost graceful eviction notice when a higher-epoch DesktopHost connects.",
    },
    MethodDescriptor {
        method: METHOD_CLIENT_EVENT,
        direction: MethodDirection::ServerToClientNotification,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ClientEventDto",
        result_type: None,
        summary: "Server->UiClient ordered ClientEvent push notification.",
    },
    MethodDescriptor {
        method: METHOD_DESKTOP_WORKSPACE_EVENT,
        direction: MethodDirection::ServerToClientNotification,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DesktopWorkspaceEventDto",
        result_type: None,
        summary: "Server->UiClient push for an observation this window opened.",
    },
    MethodDescriptor {
        method: METHOD_DOC_BRIDGE_NEEDS_RESYNC,
        direction: MethodDirection::ServerToClientNotification,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocBridgeNeedsResyncNotification",
        result_type: None,
        summary: "Server->UiClient notice that a doc-bridge subscription lagged and must reopen snapshot.",
    },
];

// ============================================================================
// Server -> Client reverse RPC payloads (DesktopHost)
// ============================================================================

/// `host/kek-wrap` (Server -> DesktopHost) parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKekWrapParams {
    pub namespace: String,
    pub key_id: String,
    pub plaintext_kek_b64: String,
}

/// `host/kek-wrap` (DesktopHost -> Server) result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKekWrapResult {
    pub key_id: String,
    pub wrapped_kek_b64: String,
}

/// `host/kek-unwrap` (Server -> DesktopHost) parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKekUnwrapParams {
    pub namespace: String,
    pub key_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_kek_b64: Option<String>,
}

/// `host/kek-unwrap` (DesktopHost -> Server) result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKekUnwrapResult {
    pub plaintext_kek_b64: String,
}

/// `host/passkey-assert` (Server -> DesktopHost) parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPasskeyAssertParams {
    #[serde(default)]
    pub challenge_b64: String,
    #[serde(default)]
    pub rp_id: String,
    #[serde(default)]
    pub allow_credential_ids_b64: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_handle_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prf_input_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_credential_ids_b64: Option<Vec<String>>,
}

/// `host/passkey-assert` (DesktopHost -> Server) result.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPasskeyAssertResult {
    #[serde(default)]
    pub assertion_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_handle_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_verified: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prf_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prf_output_b64: Option<String>,
}

/// `host/recovery-file-dialog` (Server -> DesktopHost) parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRecoveryFileDialogParams {
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_path: Option<String>,
}

/// `host/recovery-file-dialog` (DesktopHost -> Server) result.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRecoveryFileDialogResult {
    pub canceled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
}

/// `host/auth-token` (Server -> DesktopHost) parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostAuthTokenParams {
    pub server_id: String,
    #[serde(default)]
    pub force_refresh: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_kind: Option<String>,
}

/// `host/auth-token` (DesktopHost -> Server) result.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostAuthTokenResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_epoch_ms: Option<u64>,
}

/// `host/preempted` (Server -> DesktopHost) graceful eviction notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPreemptedNotification {
    pub old_epoch: u64,
    pub new_epoch: u64,
    pub reason: String,
}

// ============================================================================
// DesktopHost control-plane payloads
// ============================================================================

/// `profile/switch` request parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileSwitchParams {
    pub server_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discovery_json: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_workspace_id: Option<WorkspaceId>,
    #[serde(default)]
    pub read_only_offline: bool,
}

/// `profile/switch` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileSwitchResult {
    pub server_id: String,
    pub scoped_data_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_workspace_id: Option<WorkspaceId>,
}

/// `daemon/start` request parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStartParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default)]
    pub read_only_offline: bool,
    /// Optional verified account identifier already known by DesktopHost so
    /// cold `daemon/start` can scope client reuse without waiting on a
    /// network-bound `host/auth-token` lookup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

/// `daemon/stop` request parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStopParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drain_timeout_ms: Option<u64>,
}

/// `daemon/stop` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStopResult {
    pub stopped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// `daemon/status` request parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatusParams {}

/// `daemon/start` and `daemon/status` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStatusResult {
    pub running: bool,
    pub state: String,
    pub connection_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_server_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default)]
    pub active_agent_turns: u32,
    #[serde(default)]
    pub server_version: String,
    #[serde(default)]
    pub protocol_version: u32,
}

/// `daemon/debug-snapshot` request parameters (empty object).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonDebugSnapshotParams {}

/// Snapshot of one active transport connection in `lody-app-server`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveConnectionSnapshot {
    pub conn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ClientRole>,
    pub connected_ms: u64,
    pub outbound_queued_bytes: usize,
    pub last_ack_seq: u32,
}

/// Metadata entry for a recent sync-log file under `<data_dir>/sync-logs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncLogFileEntry {
    pub name: String,
    pub size_bytes: u64,
    pub modified_ms: i64,
}

/// Non-sensitive diagnostic event retained in the server's bounded ring buffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentDiagnosticEvent {
    pub ts_ms: i64,
    pub component: String,
    pub event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
    pub summary: String,
}

/// Read-only, zero-secret diagnostic snapshot returned by `daemon/debug-snapshot`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonDebugSnapshot {
    pub version: String,
    pub pid: u32,
    pub uptime_ms: u64,
    pub data_dir: String,
    pub active_connections: Vec<ActiveConnectionSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_host_epoch: Option<u64>,
    pub agent_subsystem_enabled: bool,
    pub active_agent_turns: u32,
    pub sync_log_dir: String,
    pub sync_log_files: Vec<SyncLogFileEntry>,
    pub recent_events: Vec<RecentDiagnosticEvent>,
}

/// Reason for a `server/shutdown` request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerShutdownReason {
    UpgradeHandoff,
    UserExit,
    HostRestart,
}

/// `server/shutdown` request parameters (`DesktopHost` only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerShutdownParams {
    pub reason: ServerShutdownReason,
    #[serde(default)]
    pub force: bool,
    #[serde(
        default,
        alias = "drain_timeout_ms",
        skip_serializing_if = "Option::is_none"
    )]
    pub drain_timeout_ms: Option<u64>,
}

/// Disposition of a `server/shutdown` request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerShutdownDisposition {
    Ack,
    Busy,
}

/// `server/shutdown` structured response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerShutdownResult {
    pub disposition: ServerShutdownDisposition,
    pub accepted: bool,
    pub shutting_down: bool,
    pub active_agent_turns: u32,
    pub reason: ServerShutdownReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// `ui/mint-token` request parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiMintTokenParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
}

/// `ui/mint-token` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiMintTokenResult {
    pub ui_token: String,
    pub role: ClientRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_epoch_ms: Option<u64>,
}

/// `runner/mint-token` request parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerMintTokenParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<u64>,
}

/// `runner/mint-token` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerMintTokenResult {
    pub runner_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invocation_token: Option<String>,
    pub role: ClientRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_epoch_ms: Option<u64>,
}

// ============================================================================
// UiClient payloads (zero-key LodyClientPort + ExternalDocBridgePort)
// ============================================================================

/// Wire DTO mirroring `lody_client::ClientCommand` without coupling `lody-app-protocol` to IO.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "domain", rename_all = "snake_case")]
pub enum ClientCommandDto {
    Auth {
        action: String,
        #[serde(default)]
        payload: Value,
    },
    Workspace {
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_id: Option<WorkspaceId>,
        #[serde(default)]
        payload: Value,
    },
    Session {
        action: String,
        workspace_id: WorkspaceId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<SessionId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<TurnId>,
        #[serde(default)]
        payload: Value,
    },
    History {
        action: String,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        #[serde(default)]
        payload: Value,
    },
    Project {
        action: String,
        workspace_id: WorkspaceId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        local_project_id: Option<LocalProjectId>,
        #[serde(default)]
        payload: Value,
    },
    Schedule {
        action: String,
        workspace_id: WorkspaceId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        schedule_id: Option<String>,
        #[serde(default)]
        payload: Value,
    },
    Automation {
        action: String,
        workspace_id: WorkspaceId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        automation_id: Option<String>,
        #[serde(default)]
        payload: Value,
    },
    Machine {
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_id: Option<WorkspaceId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine_id: Option<MachineId>,
        #[serde(default)]
        payload: Value,
    },
    E2ee {
        action: String,
        workspace_id: WorkspaceId,
        #[serde(default)]
        payload: Value,
    },
    Extended {
        namespace: String,
        action: String,
        schema_version: u32,
        payload: Value,
    },
}

/// Wire DTO mirroring `lody_client::ClientReply`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ClientReplyDto {
    Accepted,
    Json { schema_version: u32, data: Value },
}

/// `client/execute` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientExecuteParams {
    pub command: ClientCommandDto,
}

/// `client/execute` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientExecuteResult {
    pub reply: ClientReplyDto,
}

/// `client/subscribe-events` parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientSubscribeEventsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_seq: Option<u64>,
    #[serde(default)]
    pub filter_categories: Vec<String>,
}

/// `client/subscribe-events` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientSubscribeEventsResult {
    pub subscribed: bool,
    pub current_seq: u64,
}

/// `client/unsubscribe-events` parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientUnsubscribeEventsParams {}

/// `client/unsubscribe-events` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientUnsubscribeEventsResult {
    pub unsubscribed: bool,
}

/// Catalog mutation event DTO pushed to `UiClient`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CatalogEventDto {
    WorkspaceAttached {
        workspace_id: WorkspaceId,
        security_mode: WorkspaceSecurityMode,
    },
    WorkspaceDetached {
        workspace_id: WorkspaceId,
    },
    SessionListUpdated {
        workspace_id: WorkspaceId,
    },
}

/// Session-scoped runtime/history event DTO pushed to `UiClient`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SessionEventDto {
    ActivityChanged {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        state: String,
    },
    HistoryAppended {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        revision: u64,
    },
}

/// Non-secret E2EE status transition DTO pushed to `UiClient`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum E2eeStateDto {
    Locked {
        workspace_id: WorkspaceId,
    },
    Unlocked {
        workspace_id: WorkspaceId,
        genesis_hash: String,
    },
    PinRejected {
        workspace_id: WorkspaceId,
        reason: String,
    },
}

/// Client lifecycle status DTO pushed to `UiClient`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ClientStatusDto {
    Stopped,
    Starting,
    Ready {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active_workspace: Option<WorkspaceId>,
    },
    Degraded {
        reason: String,
    },
}

/// Typed body of a [`ClientEventDto`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "category", rename_all = "snake_case")]
pub enum ClientEventKindDto {
    Catalog(CatalogEventDto),
    Session(SessionEventDto),
    E2ee(E2eeStateDto),
    Status(ClientStatusDto),
    NeedsResync {
        skipped_messages: u64,
        reason: String,
    },
}

/// Ordered event envelope pushed over `client/event` notifications.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientEventDto {
    pub seq: u64,
    pub timestamp_ms: EpochMs,
    pub kind: ClientEventKindDto,
}

/// `desktop-workspace/event` body: one push for an observation of this connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWorkspaceEventDto {
    pub channel: String,
    pub payload: Value,
}

/// `doc-bridge/open` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeOpenParams {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
}

/// `doc-bridge/open` result; raw bytes follow on 18-byte wire frame (`DocOpenSnapshot`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeOpenResult {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
    pub snapshot_bytes: usize,
    pub wire_frame_kind: WireFrameKind,
}

/// `doc-bridge/apply-local-update` metadata parameters (raw bytes travel on 18-byte wire frame `DocLocalUpdate`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeApplyLocalUpdateParams {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
    pub expected_bytes: usize,
}

/// `doc-bridge/apply-local-update` / `DocLocalUpdate` acknowledgement result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeApplyLocalUpdateResult {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
    pub applied_bytes: usize,
}

/// `doc-bridge/subscribe-updates` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeSubscribeParams {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
}

/// `doc-bridge/subscribe-updates` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeSubscribeResult {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
    pub subscribed: bool,
}

/// `doc-bridge/close` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeCloseParams {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
}

/// `doc-bridge/close` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeCloseResult {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
    pub closed: bool,
}

/// `doc-bridge/needs-resync` notification pushed when a doc update subscription lags.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocBridgeNeedsResyncNotification {
    pub workspace_id: WorkspaceId,
    pub doc_id: String,
    pub skipped_messages: u64,
    pub reason: String,
}

// ============================================================================
// AgentRunner payloads
// ============================================================================

/// `machine/rpc` parameters (AgentRunner).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineRpcParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

/// `machine/rpc` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineRpcResult {
    pub ok: bool,
    pub data: Value,
}

/// Descriptor for an exposed Lody MCP tool.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolDescriptor {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

/// `mcp/list-tools` parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpListToolsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// `mcp/list-tools` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpListToolsResult {
    pub tools: Vec<McpToolDescriptor>,
}

/// `mcp/call-tool` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCallToolParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(alias = "name")]
    pub tool_name: String,
    #[serde(default)]
    pub arguments: Value,
}

/// `mcp/call-tool` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCallToolResult {
    pub is_error: bool,
    pub content: Value,
}

/// `session/call-tool` parameters.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCallToolParams {
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub tool_name: String,
    #[serde(default)]
    pub arguments: Value,
}

/// `session/call-tool` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCallToolResult {
    pub ok: bool,
    pub output: Value,
}

/// `file/resolve-local` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileResolveLocalParams {
    pub workspace_id: String,
    pub session_id: String,
    pub path: String,
}

/// `file/resolve-local` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileResolveLocalResult {
    pub resolved_path: String,
    pub exists: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

/// `preview-endpoint/report` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewEndpointReportParams {
    pub workspace_id: String,
    pub session_id: String,
    pub protocol: String,
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_server_type: Option<String>,
}

/// `preview-endpoint/report` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewEndpointReportResult {
    pub accepted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// `preview-endpoint/status` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewEndpointStatusParams {
    pub workspace_id: String,
    pub session_id: String,
}

/// Single active preview endpoint descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewEndpointInfo {
    pub endpoint_id: String,
    pub protocol: String,
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// `preview-endpoint/status` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewEndpointStatusResult {
    pub active: bool,
    pub endpoints: Vec<PreviewEndpointInfo>,
}

/// `preview-endpoint/revoke` parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewEndpointRevokeParams {
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
}

/// `preview-endpoint/revoke` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewEndpointRevokeResult {
    pub revoked: bool,
}

// ============================================================================
// Pure single-source role & security-boundary authorization policies
// ============================================================================

/// Returns `true` when `method` is a handshake lifecycle method.
pub fn is_handshake_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_INITIALIZE | METHOD_INITIALIZED | METHOD_INITIALIZED_LEGACY
    )
}

/// Returns `true` when `method` is forbidden on `UiClient` / `AgentRunner` app-server surfaces
/// (key custody, KEK wrap/unwrap, passkey assertion, device pairing/recovery).
pub fn is_app_server_ui_forbidden_method(method: &str) -> bool {
    let lower = method.trim().to_ascii_lowercase();
    APP_SERVER_UI_FORBIDDEN_METHODS.contains(&lower.as_str())
        || lower.starts_with("host/")
        || lower.starts_with("e2ee/")
        || lower.starts_with("pairing/")
        || lower.starts_with("recovery/")
}

/// Enforces strict three-role isolation for inbound Client->Server JSON-RPC methods
/// after the 3-step handshake has reached `Ready`.
pub fn authorize_role_method(role: ClientRole, raw_method: &str) -> PortResult<()> {
    let method = raw_method.trim();
    if method.is_empty() {
        return Err(PortError::new(PortErrorKind::InvalidInput, "empty method"));
    }
    if is_app_server_ui_forbidden_method(method) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "method '{method}' is forbidden for app-server role '{}'",
                role.as_str()
            ),
        ));
    }

    let allowed = METHOD_CATALOG.iter().any(|desc| {
        desc.method == method
            && matches!(
                desc.direction,
                MethodDirection::ClientToServerRequest
                    | MethodDirection::ClientToServerNotification
            )
            && !is_handshake_method(desc.method)
            && desc.allowed_roles.contains(&role)
    });

    if !allowed {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "role '{}' is forbidden from calling '{method}'",
                role.as_str()
            ),
        ));
    }
    Ok(())
}

/// Explicit allowlist of non-key-export E2EE actions permitted for `UiClient` via `client/execute`.
///
/// Key-exporting (`export_notification_keys`), key-custody (`read_kek`, `unwrap_kek`, `wrap_kek`,
/// `export_private_key`), and any unknown E2EE actions are strictly forbidden on `UiClient`.
pub const UI_CLIENT_ALLOWED_E2EE_ACTIONS: &[&str] = &[
    "pin_security_mode",
    "status",
    "get_state",
    "create_group",
    "sync_ledger",
    "sync_envelopes",
    "pair_initiate",
    "pair_approve",
    "pair_complete",
    "pair_list_pending",
    "pair_withdraw",
    "pair_decline",
    "invite_member",
    "admit_member",
    "rotate_epoch",
    "resume_pending_rotations",
    "revoke_device",
    "remove_member",
    "list_devices",
    "write_device_note",
    "rpc_secret_send",
    "agent_config",
    "vault_create",
    "vault_unlock",
    "vault_add_slot",
    "vault_remove_slot",
    "lock",
    "unlock",
    "complete_pending_wipe",
    "security_code",
    "desktop_prepare_creation",
    "desktop_record_created",
    "desktop_open",
    "desktop_close",
    "desktop_status",
    "desktop_refresh",
    "desktop_read_identity",
    "desktop_upgrade_halt",
    "desktop_ingest_ledger_records",
    "desktop_ledger_view",
    "desktop_reset_identity",
    "desktop_content_streams_token",
    "desktop_private",
    "desktop_seal",
    "desktop_open_content",
    "desktop_prepare_dispatch",
    "desktop_accept_dispatch_response",
    "desktop_prepare_feature_rpc",
    "desktop_accept_feature_rpc_response",
    "desktop_sign_permission_response",
    "desktop_sign_schedule_declaration",
    "desktop_sign_fork_claim_resolution",
    "desktop_prepare_local_agent",
    "desktop_admit_local_agent",
    "desktop_reset_local_agent",
    "desktop_request_account_pairing",
    "desktop_account_pairing_request",
    "desktop_cancel_account_pairing",
    "desktop_account_pairing_code",
    "desktop_inspect_account_pairing",
    "desktop_approve_account_pairing",
    "desktop_decline_account_pairing",
    "desktop_management_state",
    "desktop_update_keys",
    "desktop_revoke_device",
    "desktop_revoke_device_and_rotate",
    "desktop_create_member_invitation",
    "desktop_revoke_member_invitation",
    "desktop_prepare_member_join",
    "desktop_claim_member_join",
    "desktop_pending_member_join",
    "desktop_cancel_pending_member_join",
    "desktop_member_join_requests",
    "desktop_approve_member_join",
    "desktop_reject_member_join",
    "desktop_member_key_deliveries",
    "desktop_retry_member_key_delivery",
    "desktop_remove_member",
    "desktop_set_member_role",
    "desktop_transfer_ownership",
    "desktop_recovery_replacement_plan",
    "desktop_recent_account_security_events",
    "desktop_recovery_passkey_available",
    "desktop_recovery_passkey_default_label",
    "desktop_create_recovery_vault",
    "desktop_save_recovery_vault_file",
    "desktop_set_recovery_password",
    "desktop_remove_recovery_password",
    "desktop_setup_workspace_recovery",
    "desktop_setup_recovery_for_workspaces",
    "desktop_list_recovery_passkeys",
    "desktop_add_recovery_passkey",
    "desktop_remove_recovery_passkey",
    "desktop_begin_recovery_replacement",
    "desktop_replace_recovery_vault",
    "desktop_continue_recovery_replacement",
    "desktop_abandon_recovery_replacement",
    "desktop_inspect_recovery_file",
    "desktop_restore_from_recovery_file",
    "desktop_read_machine_sharing",
    "desktop_update_machine_sharing",
    "desktop_begin_remote_machine_pairing",
    "desktop_inspect_remote_machine_pairing",
    "desktop_approve_remote_machine_pairing",
    "desktop_cancel_remote_machine_pairing",
];

/// Explicit allowlist of E2EE actions permitted for `DesktopHost` (including `export_notification_keys`).
pub const DESKTOP_HOST_ALLOWED_E2EE_ACTIONS: &[&str] = &[
    "pin_security_mode",
    "status",
    "get_state",
    "create_group",
    "sync_ledger",
    "sync_envelopes",
    "pair_initiate",
    "pair_approve",
    "pair_complete",
    "pair_list_pending",
    "pair_withdraw",
    "pair_decline",
    "invite_member",
    "admit_member",
    "rotate_epoch",
    "resume_pending_rotations",
    "revoke_device",
    "remove_member",
    "list_devices",
    "write_device_note",
    "export_notification_keys",
    "rpc_secret_send",
    "agent_config",
    "vault_create",
    "vault_unlock",
    "vault_add_slot",
    "vault_remove_slot",
    "rewrap_kek",
    "lock",
    "unlock",
    "complete_pending_wipe",
    "security_code",
    "desktop_prepare_creation",
    "desktop_record_created",
    "desktop_open",
    "desktop_close",
    "desktop_status",
    "desktop_refresh",
    "desktop_read_identity",
    "desktop_upgrade_halt",
    "desktop_ingest_ledger_records",
    "desktop_ledger_view",
    "desktop_reset_identity",
    "desktop_content_streams_token",
    "desktop_private",
    "desktop_seal",
    "desktop_open_content",
    "desktop_prepare_dispatch",
    "desktop_accept_dispatch_response",
    "desktop_prepare_feature_rpc",
    "desktop_accept_feature_rpc_response",
    "desktop_sign_permission_response",
    "desktop_sign_schedule_declaration",
    "desktop_sign_fork_claim_resolution",
    "desktop_prepare_local_agent",
    "desktop_admit_local_agent",
    "desktop_reset_local_agent",
    "desktop_request_account_pairing",
    "desktop_account_pairing_request",
    "desktop_cancel_account_pairing",
    "desktop_account_pairing_code",
    "desktop_inspect_account_pairing",
    "desktop_approve_account_pairing",
    "desktop_decline_account_pairing",
    "desktop_management_state",
    "desktop_update_keys",
    "desktop_revoke_device",
    "desktop_revoke_device_and_rotate",
    "desktop_create_member_invitation",
    "desktop_revoke_member_invitation",
    "desktop_prepare_member_join",
    "desktop_claim_member_join",
    "desktop_pending_member_join",
    "desktop_cancel_pending_member_join",
    "desktop_member_join_requests",
    "desktop_approve_member_join",
    "desktop_reject_member_join",
    "desktop_member_key_deliveries",
    "desktop_retry_member_key_delivery",
    "desktop_remove_member",
    "desktop_set_member_role",
    "desktop_transfer_ownership",
    "desktop_recovery_replacement_plan",
    "desktop_recent_account_security_events",
    "desktop_recovery_passkey_available",
    "desktop_recovery_passkey_default_label",
    "desktop_create_recovery_vault",
    "desktop_save_recovery_vault_file",
    "desktop_set_recovery_password",
    "desktop_remove_recovery_password",
    "desktop_setup_workspace_recovery",
    "desktop_setup_recovery_for_workspaces",
    "desktop_list_recovery_passkeys",
    "desktop_add_recovery_passkey",
    "desktop_remove_recovery_passkey",
    "desktop_begin_recovery_replacement",
    "desktop_replace_recovery_vault",
    "desktop_continue_recovery_replacement",
    "desktop_abandon_recovery_replacement",
    "desktop_inspect_recovery_file",
    "desktop_restore_from_recovery_file",
    "desktop_read_machine_sharing",
    "desktop_update_machine_sharing",
    "desktop_begin_remote_machine_pairing",
    "desktop_inspect_remote_machine_pairing",
    "desktop_approve_remote_machine_pairing",
    "desktop_cancel_remote_machine_pairing",
];

/// Explicit allowlist of read/presence `machine` actions permitted for `UiClient`.
pub const UI_CLIENT_ALLOWED_MACHINE_ACTIONS: &[&str] = &[
    "register",
    "verify_access",
    "read_agent_configs",
    "read_acp_capabilities",
    "list_state",
    "read_presence",
    "set_presence",
];

/// Explicit allowlist of `machine/rpc` sub-methods permitted for `AgentRunner`.
pub const AGENT_RUNNER_ALLOWED_MACHINE_RPC_METHODS: &[&str] = &[
    "machine/ping",
    "machine/status",
    "session/live-status",
    "session/dispatch-turn",
    "session/cancel",
    "session/steer",
];

/// Enforces role-based E2EE action allowlisting (`export_notification_keys` is `DesktopHost`-only).
pub fn authorize_e2ee_action(role: ClientRole, action: &str) -> PortResult<()> {
    let normalized = action.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee action must not be empty",
        ));
    }
    let allowed = match role {
        ClientRole::DesktopHost => DESKTOP_HOST_ALLOWED_E2EE_ACTIONS.contains(&normalized.as_str()),
        ClientRole::UiClient => UI_CLIENT_ALLOWED_E2EE_ACTIONS.contains(&normalized.as_str()),
        ClientRole::AgentRunner => false,
    };
    if !allowed {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "role '{}' is zero-key/forbidden from E2EE action '{action}'",
                role.as_str()
            ),
        ));
    }
    Ok(())
}

/// Enforces `UiClient` zero-key invariants inside `client/execute`.
///
/// Renderer windows may dispatch `lody-client` commands, but may NEVER read private keys,
/// KEKs, notification subkeys (`export_notification_keys`), machine credentials, or invoke
/// `E2eeLocalOnlyMethod` / custody actions.
pub fn authorize_ui_client_command(command: &ClientCommandDto) -> PortResult<()> {
    match command {
        ClientCommandDto::E2ee { action, .. } => {
            authorize_e2ee_action(ClientRole::UiClient, action)
        }
        ClientCommandDto::Machine { action, .. } => {
            let normalized = action.trim().to_ascii_lowercase();
            if normalized.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "machine action must not be empty",
                ));
            }
            if !UI_CLIENT_ALLOWED_MACHINE_ACTIONS.contains(&normalized.as_str()) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "UiClient is zero-key and forbidden from non-allowlisted machine action '{action}'"
                    ),
                ));
            }
            Ok(())
        }
        ClientCommandDto::Extended {
            namespace, action, ..
        } => {
            let ns = namespace.trim().to_ascii_lowercase();
            if matches!(
                ns.as_str(),
                "e2ee_local_only"
                    | "custody"
                    | "host"
                    | "mcp"
                    | "runner"
                    | "daemon"
                    | "server"
                    | "profile"
                    | "agentsubsystem"
            ) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "UiClient is forbidden from extended namespace '{namespace}' action '{action}'"
                    ),
                ));
            }
            Ok(())
        }
        ClientCommandDto::Auth { .. }
        | ClientCommandDto::Workspace { .. }
        | ClientCommandDto::Session { .. }
        | ClientCommandDto::History { .. }
        | ClientCommandDto::Project { .. }
        | ClientCommandDto::Schedule { .. }
        | ClientCommandDto::Automation { .. } => Ok(()),
    }
}

/// Enforces `AgentRunner` strict allowlist inside `machine/rpc`:
/// only admitted machine/session sub-methods are permitted; any unknown or personal/host/E2EE
/// sub-method fails closed with `Forbidden`.
pub fn authorize_agent_runner_machine_rpc(sub_method: &str) -> PortResult<()> {
    let trimmed = sub_method.trim();
    if trimmed.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "machine/rpc method must not be empty",
        ));
    }
    if !AGENT_RUNNER_ALLOWED_MACHINE_RPC_METHODS.contains(&trimmed) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "AgentRunner is forbidden from invoking non-allowlisted method '{sub_method}' via machine/rpc"
            ),
        ));
    }
    Ok(())
}

/// Enforces role authorization on 18-byte hybrid wire frames (`DocLocalUpdate`,
/// `EncryptedAttachmentChunk`, `RpcJson`, and transport control frames).
pub fn authorize_wire_frame(role: ClientRole, kind: WireFrameKind) -> PortResult<()> {
    match (role, kind) {
        (_, WireFrameKind::RpcJson)
        | (_, WireFrameKind::Ack)
        | (_, WireFrameKind::Ping)
        | (_, WireFrameKind::Pong)
        | (_, WireFrameKind::Close) => Ok(()),
        (ClientRole::UiClient, WireFrameKind::DocLocalUpdate) => Ok(()),
        (
            ClientRole::UiClient | ClientRole::DesktopHost,
            WireFrameKind::EncryptedAttachmentChunk,
        ) => Ok(()),
        (_, WireFrameKind::DocOpenSnapshot | WireFrameKind::DocRemoteUpdate) => {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "role '{}' is forbidden from sending server-outbound frame {:?}",
                    role.as_str(),
                    kind
                ),
            ))
        }
        (_, WireFrameKind::DocLocalUpdate | WireFrameKind::EncryptedAttachmentChunk) => {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "role '{}' is forbidden from sending binary frame {:?}",
                    role.as_str(),
                    kind
                ),
            ))
        }
    }
}
