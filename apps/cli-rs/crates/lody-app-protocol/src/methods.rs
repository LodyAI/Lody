use crate::frame::WireFrameKind;
use crate::handshake::{
    ClientRole, METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_INITIALIZED_LEGACY,
};
use lody_ports::{
    E2eeAction, LocalProjectId, MachineId, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    WorkspaceId,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Method names exclusively handled via Server->Client reverse RPCs to `DesktopHost`.
pub const METHOD_HOST_KEK_WRAP: &str = "host/kek-wrap";
pub const METHOD_HOST_KEK_UNWRAP: &str = "host/kek-unwrap";
pub const METHOD_HOST_PASSKEY_ASSERT: &str = "host/passkey-assert";
pub const METHOD_HOST_RECOVERY_FILE_DIALOG: &str = "host/recovery-file-dialog";
pub const METHOD_HOST_NEXT_PERSONAL_PAIRING: &str = "host/next-personal-pairing";
pub const METHOD_HOST_TAKE_PROJECT_DIRECTORY: &str = "host/take-project-directory";
pub const METHOD_HOST_AUTH_TOKEN: &str = "host/auth-token";
pub const METHOD_HOST_PREEMPTED: &str = "host/preempted";

/// `DesktopHost` control-plane methods.
pub const METHOD_DAEMON_START: &str = "daemon/start";
pub const METHOD_DAEMON_STOP: &str = "daemon/stop";
pub const METHOD_DAEMON_STATUS: &str = "daemon/status";
pub const METHOD_DAEMON_DEBUG_SNAPSHOT: &str = "daemon/debug-snapshot";
pub const METHOD_SERVER_SHUTDOWN: &str = "server/shutdown";
pub const METHOD_UI_MINT_TOKEN: &str = "ui/mint-token";
pub const METHOD_RUNNER_MINT_TOKEN: &str = "runner/mint-token";

/// Negotiated only with the spawning Desktop Next host. Role checks still apply.
pub const NEXT_HOST_CAPABILITY: &str = "desktop-next-host-v1";
pub const METHOD_AGENT_STATUS: &str = "agent/status";
pub const METHOD_AGENT_START: &str = "agent/start";
pub const METHOD_AGENT_STOP: &str = "agent/stop";
pub const METHOD_AGENT_RESTART: &str = "agent/restart";
pub const METHOD_RUNTIME_NETWORK_CHANGED: &str = "runtime/networkChanged";
pub const METHOD_RUNTIME_SUSPEND: &str = "runtime/suspend";
pub const METHOD_RUNTIME_RESUME: &str = "runtime/resume";
pub const METHOD_RUNTIME_TRIM_MEMORY: &str = "runtime/trimMemory";

pub fn is_next_host_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_AGENT_STATUS
            | METHOD_AGENT_START
            | METHOD_AGENT_STOP
            | METHOD_AGENT_RESTART
            | METHOD_RUNTIME_NETWORK_CHANGED
            | METHOD_RUNTIME_SUSPEND
            | METHOD_RUNTIME_RESUME
            | METHOD_RUNTIME_TRIM_MEMORY
    )
}

/// `UiClient` methods and notifications.
pub const METHOD_CLIENT_EXECUTE: &str = "client/execute";
pub const METHOD_DESKTOP_WORKSPACE_EVENT: &str = "desktop-workspace/event";
pub const METHOD_WORKSPACE_ATTACH: &str = "workspace/attach";
pub const METHOD_WORKSPACE_DETACH: &str = "workspace/detach";
pub const METHOD_VIEW_WATCH: &str = "view/watch";
pub const METHOD_VIEW_READ: &str = "view/read";
pub const METHOD_WATCH_CLOSE: &str = "watch/close";
pub const METHOD_CALL_CANCEL: &str = "call/cancel";
pub const METHOD_INPUT_SUBMIT: &str = "input/submit";
pub const METHOD_INPUT_RETRY: &str = "input/retry";
pub const METHOD_INPUT_ABANDON: &str = "input/abandon";
pub const METHOD_QUEUE_MOVE: &str = "queue/move";
pub const METHOD_QUEUE_EDIT: &str = "queue/edit";
pub const METHOD_QUEUE_PROMOTE: &str = "queue/promote";
pub const METHOD_QUEUE_WITHDRAW: &str = "queue/withdraw";
pub const METHOD_INTERACTION_RESPOND: &str = "interaction/respond";
pub const METHOD_INTERACTION_HOLD: &str = "interaction/hold";
pub const METHOD_DRAFT_SAVE: &str = "draft/save";
pub const METHOD_DRAFT_CLEAR: &str = "draft/clear";
pub const METHOD_TURN_STOP: &str = "turn/stop";
pub const METHOD_ATTACHMENT_STAGE: &str = "attachment/stage";
pub const METHOD_ATTACHMENT_CANCEL: &str = "attachment/cancel";
pub const METHOD_VIEW_CHANGED: &str = "view/changed";
pub const METHOD_VIEW_ACK: &str = "view/ack";
pub const METHOD_SCOPE_INVALIDATED: &str = "scope/invalidated";

/// Canonical Phase 3E domain mutation methods (`specs/rust-app-server-protocol.md` §3.5).
pub const METHOD_SESSION_CREATE: &str = "session/create";
pub const METHOD_SESSION_RENAME: &str = "session/rename";
pub const METHOD_SESSION_SET_ARCHIVED: &str = "session/setArchived";
pub const METHOD_SESSION_SET_PINNED: &str = "session/setPinned";
pub const METHOD_SESSION_DELETE: &str = "session/delete";
pub const METHOD_SESSION_BATCH: &str = "session/batch";
pub const METHOD_SESSION_CREATE_TAB: &str = "session/createTab";
pub const METHOD_SESSION_NEW_CHILD: &str = "session/newChild";
pub const METHOD_NAVIGATION_MOVE_SESSION: &str = "navigation/moveSession";
pub const METHOD_NAVIGATION_MOVE_SECTION: &str = "navigation/moveSection";
pub const METHOD_SETTINGS_CHANGE: &str = "settings/change";
pub const METHOD_SCHEDULE_SAVE: &str = "schedule/save";
pub const METHOD_SCHEDULE_RUN: &str = "schedule/run";
pub const METHOD_AUTOMATION_CONFIGURE: &str = "automation/configure";
pub const METHOD_AUTOMATION_CANCEL: &str = "automation/cancel";
pub const METHOD_PROVIDER_INSTALL: &str = "provider/install";
pub const METHOD_PROVIDER_PROBE: &str = "provider/probe";
pub const METHOD_PROVIDER_AUTHENTICATE: &str = "provider/authenticate";
pub const METHOD_CATALOG_CREATE: &str = "catalog/create";
pub const METHOD_CATALOG_UPDATE: &str = "catalog/update";
pub const METHOD_CATALOG_DELETE: &str = "catalog/delete";
pub const METHOD_PROJECT_ADD: &str = "project/add";
pub const METHOD_PROJECT_REMOVE: &str = "project/remove";
pub const METHOD_PROJECT_ARCHIVE: &str = "project/archive";
pub const METHOD_PROJECT_ENABLE: &str = "project/enable";
pub const METHOD_PROJECT_STOP: &str = "project/stop";
pub const METHOD_AGENT_RENAME: &str = "agent/rename";
pub const METHOD_AGENT_DELETE: &str = "agent/delete";
pub const METHOD_AGENT_SELECT_SESSION_MODEL: &str = "agent/selectSessionModel";

/// Canonical Phase 4.1 cloud, account, pairing, governance, and ledger methods
/// (`specs/rust-app-server-protocol.md` §3.2).
pub const METHOD_AUTH_START: &str = "auth/start";
pub const METHOD_AUTH_CANCEL: &str = "auth/cancel";
pub const METHOD_AUTH_RETRY: &str = "auth/retry";
pub const METHOD_AUTH_SIGN_OUT: &str = "auth/signOut";
pub const METHOD_WORKSPACE_SELECT: &str = "workspace/select";
pub const METHOD_WORKSPACE_CREATE: &str = "workspace/create";
pub const METHOD_WORKSPACE_RECONNECT: &str = "workspace/reconnect";
pub const METHOD_PAIRING_START: &str = "pairing/start";
pub const METHOD_ADMISSION_DECIDE: &str = "admission/decide";
pub const METHOD_MACHINE_RESOLVE_CONFLICTS: &str = "machine/resolveConflicts";
pub const METHOD_LEDGER_AUDIT: &str = "ledger/audit";
pub const METHOD_LEDGER_COMPARE: &str = "ledger/compare";

/// Canonical Phase 3G session and proposal commands (`specs/rust-app-server-protocol.md` §3.3).
pub const METHOD_SESSION_RETRY_SYNC: &str = "session/retrySync";
pub const METHOD_SESSION_EDIT_AND_RESEND: &str = "session/editAndResend";
pub const METHOD_SESSION_FORK: &str = "session/fork";
pub const METHOD_SESSION_GOAL: &str = "session/goal";
pub const METHOD_PROPOSAL_DECIDE: &str = "proposal/decide";
pub const METHOD_SESSION_MARK_READ: &str = "session/markRead";
pub const METHOD_SESSION_MARK_UNREAD: &str = "session/markUnread";
pub const METHOD_SESSION_ACKNOWLEDGE_FAILURE: &str = "session/acknowledgeFailure";
pub const METHOD_SESSION_SUGGEST_TITLE: &str = "session/suggestTitle";
pub const METHOD_SESSION_SET_TAB_CLOSED: &str = "session/setTabClosed";
pub const METHOD_SESSION_SET_COLLABORATION_STOPPED: &str = "session/setCollaborationStopped";
pub const METHOD_SESSION_SET_PARENT: &str = "session/setParent";
pub const METHOD_SESSION_SET_STATUS: &str = "session/setStatus";
pub const METHOD_SESSION_UNDO_STATUS: &str = "session/undoStatus";
pub const METHOD_SESSION_TERMINATE: &str = "session/terminate";
pub const METHOD_SESSION_UPSERT_TURN: &str = "session/upsertTurn";

/// Canonical Phase 5.2a document, plugin, machine, surface, push, and share methods
/// (`specs/rust-app-server-protocol.md` §§3.4–3.6, `specs/workspace-plugins.md` §3.2).
pub const METHOD_DOC_OPEN: &str = "doc/open";
pub const METHOD_DOC_READ: &str = "doc/read";
pub const METHOD_DOC_EDIT: &str = "doc/edit";
pub const METHOD_DOC_CLOSE: &str = "doc/close";
pub const METHOD_PLUGIN_INVOKE: &str = "plugin/invoke";
pub const METHOD_MACHINE_PING: &str = "machine/ping";
pub const METHOD_MACHINE_SAMPLE: &str = "machine/sample";
pub const METHOD_MACHINE_RESTART: &str = "machine/restart";
pub const METHOD_MACHINE_UPGRADE: &str = "machine/upgrade";
pub const METHOD_SURFACE_UPDATE: &str = "surface/update";
pub const METHOD_PUSH_REGISTER: &str = "push/register";
pub const METHOD_PUSH_UNREGISTER: &str = "push/unregister";
pub const METHOD_SHARE_INTAKE: &str = "share/intake";
pub const METHOD_SHARE_PUBLISH: &str = "share/publish";

/// Returns `true` when `method` is one of the canonical `UiClient` wire methods.
pub fn is_canonical_ui_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_WORKSPACE_ATTACH
            | METHOD_WORKSPACE_DETACH
            | METHOD_VIEW_WATCH
            | METHOD_VIEW_READ
            | METHOD_WATCH_CLOSE
            | METHOD_CALL_CANCEL
            | METHOD_INPUT_SUBMIT
            | METHOD_INPUT_RETRY
            | METHOD_INPUT_ABANDON
            | METHOD_QUEUE_MOVE
            | METHOD_QUEUE_EDIT
            | METHOD_QUEUE_PROMOTE
            | METHOD_QUEUE_WITHDRAW
            | METHOD_INTERACTION_RESPOND
            | METHOD_INTERACTION_HOLD
            | METHOD_DRAFT_SAVE
            | METHOD_DRAFT_CLEAR
            | METHOD_TURN_STOP
            | METHOD_ATTACHMENT_STAGE
            | METHOD_ATTACHMENT_CANCEL
            | METHOD_VIEW_CHANGED
            | METHOD_VIEW_ACK
            | METHOD_SCOPE_INVALIDATED
            | METHOD_SESSION_CREATE
            | METHOD_SESSION_RENAME
            | METHOD_SESSION_SET_ARCHIVED
            | METHOD_SESSION_SET_PINNED
            | METHOD_SESSION_DELETE
            | METHOD_SESSION_BATCH
            | METHOD_SESSION_CREATE_TAB
            | METHOD_SESSION_NEW_CHILD
            | METHOD_NAVIGATION_MOVE_SESSION
            | METHOD_NAVIGATION_MOVE_SECTION
            | METHOD_SETTINGS_CHANGE
            | METHOD_SCHEDULE_SAVE
            | METHOD_SCHEDULE_RUN
            | METHOD_AUTOMATION_CONFIGURE
            | METHOD_AUTOMATION_CANCEL
            | METHOD_PROVIDER_INSTALL
            | METHOD_PROVIDER_PROBE
            | METHOD_PROVIDER_AUTHENTICATE
            | METHOD_CATALOG_CREATE
            | METHOD_CATALOG_UPDATE
            | METHOD_CATALOG_DELETE
            | METHOD_PROJECT_ADD
            | METHOD_PROJECT_REMOVE
            | METHOD_PROJECT_ARCHIVE
            | METHOD_PROJECT_ENABLE
            | METHOD_PROJECT_STOP
            | METHOD_AGENT_RENAME
            | METHOD_AGENT_DELETE
            | METHOD_AGENT_SELECT_SESSION_MODEL
            | METHOD_AUTH_START
            | METHOD_AUTH_CANCEL
            | METHOD_AUTH_RETRY
            | METHOD_AUTH_SIGN_OUT
            | METHOD_WORKSPACE_SELECT
            | METHOD_WORKSPACE_CREATE
            | METHOD_WORKSPACE_RECONNECT
            | METHOD_PAIRING_START
            | METHOD_ADMISSION_DECIDE
            | METHOD_MACHINE_RESOLVE_CONFLICTS
            | METHOD_LEDGER_AUDIT
            | METHOD_LEDGER_COMPARE
            | METHOD_SESSION_RETRY_SYNC
            | METHOD_SESSION_EDIT_AND_RESEND
            | METHOD_SESSION_FORK
            | METHOD_SESSION_GOAL
            | METHOD_PROPOSAL_DECIDE
            | METHOD_SESSION_MARK_READ
            | METHOD_SESSION_MARK_UNREAD
            | METHOD_SESSION_ACKNOWLEDGE_FAILURE
            | METHOD_SESSION_SUGGEST_TITLE
            | METHOD_SESSION_SET_TAB_CLOSED
            | METHOD_SESSION_SET_COLLABORATION_STOPPED
            | METHOD_SESSION_SET_PARENT
            | METHOD_SESSION_SET_STATUS
            | METHOD_SESSION_UNDO_STATUS
            | METHOD_SESSION_TERMINATE
            | METHOD_SESSION_UPSERT_TURN
            | METHOD_DOC_OPEN
            | METHOD_DOC_READ
            | METHOD_DOC_EDIT
            | METHOD_DOC_CLOSE
            | METHOD_PLUGIN_INVOKE
            | METHOD_MACHINE_PING
            | METHOD_MACHINE_SAMPLE
            | METHOD_MACHINE_RESTART
            | METHOD_MACHINE_UPGRADE
            | METHOD_SURFACE_UPDATE
            | METHOD_SHARE_PUBLISH
    )
}

/// Returns `true` when `method` uses the reserved control lane on a `UiClient` connection.
pub fn is_canonical_ui_control_method(method: &str) -> bool {
    matches!(
        method,
        METHOD_WORKSPACE_DETACH
            | METHOD_WATCH_CLOSE
            | METHOD_CALL_CANCEL
            | METHOD_TURN_STOP
            | METHOD_ATTACHMENT_CANCEL
            | METHOD_INPUT_ABANDON
            | METHOD_AUTOMATION_CANCEL
            | METHOD_AUTH_CANCEL
            | METHOD_AUTH_SIGN_OUT
            | METHOD_SESSION_TERMINATE
            | METHOD_DOC_CLOSE
            | METHOD_VIEW_ACK
    )
}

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
    METHOD_HOST_NEXT_PERSONAL_PAIRING,
    METHOD_HOST_TAKE_PROJECT_DIRECTORY,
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
        method: METHOD_AGENT_STATUS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "AgentStatusParams",
        result_type: Some("AgentControlResult"),
        summary: "Read the live state of the local Agent.",
    },
    MethodDescriptor {
        method: METHOD_AGENT_START,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "AgentStartParams",
        result_type: Some("AgentControlResult"),
        summary: "Start the local Agent for the current managed host.",
    },
    MethodDescriptor {
        method: METHOD_AGENT_STOP,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "AgentStopParams",
        result_type: Some("AgentControlResult"),
        summary: "Stop an idle local Agent.",
    },
    MethodDescriptor {
        method: METHOD_AGENT_RESTART,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "AgentStopParams",
        result_type: Some("AgentControlResult"),
        summary: "Restart an idle local Agent while the host intent remains current.",
    },
    MethodDescriptor {
        method: METHOD_RUNTIME_NETWORK_CHANGED,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "NetworkChangedParams",
        result_type: Some("NetworkChangedResult"),
        summary: "Record an ordered connectivity hint without changing authority.",
    },
    MethodDescriptor {
        method: METHOD_RUNTIME_SUSPEND,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "SuspendParams",
        result_type: Some("SuspendResult"),
        summary: "Pause idle storage within the host budget.",
    },
    MethodDescriptor {
        method: METHOD_RUNTIME_RESUME,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "ResumeParams",
        result_type: Some("ResumeResult"),
        summary: "Resume storage and verify local access and observations.",
    },
    MethodDescriptor {
        method: METHOD_RUNTIME_TRIM_MEMORY,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "TrimMemoryParams",
        result_type: Some("TrimMemoryResult"),
        summary: "Trim reloadable rooms while preserving writes.",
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
        method: METHOD_HOST_NEXT_PERSONAL_PAIRING,
        direction: MethodDirection::ServerToClientRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "HostPersonalPairingParams",
        result_type: Some("HostPersonalPairingResult"),
        summary: "Show, scan or confirm a personal pairing on its originating desktop window.",
    },
    MethodDescriptor {
        method: METHOD_HOST_TAKE_PROJECT_DIRECTORY,
        direction: MethodDirection::ServerToClientRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "HostTakeProjectDirectoryParams",
        result_type: Some("HostTakeProjectDirectoryResult"),
        summary: "Consume a single folder selection from the originating Desktop Next window.",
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
        method: METHOD_DESKTOP_WORKSPACE_EVENT,
        direction: MethodDirection::ServerToClientNotification,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DesktopWorkspaceEventDto",
        result_type: None,
        summary: "Server->UiClient push for an observation or E2EE status change.",
    },
    MethodDescriptor {
        method: METHOD_WORKSPACE_ATTACH,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "WorkspaceAttachParams",
        result_type: Some("WorkspaceAttachResult"),
        summary: "Attach a UiClient connection to an authorized workspace scope.",
    },
    MethodDescriptor {
        method: METHOD_WORKSPACE_DETACH,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "WorkspaceDetachParams",
        result_type: Some("WorkspaceDetachResult"),
        summary: "Detach a single workspace scope without affecting other attachments.",
    },
    MethodDescriptor {
        method: METHOD_VIEW_WATCH,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "Watch",
        result_type: Some("Snapshot"),
        summary: "Open or replace a bounded view subscription at one read cut.",
    },
    MethodDescriptor {
        method: METHOD_VIEW_READ,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "Read",
        result_type: Some(
            "Snapshot | RefreshResult | RangeResult | Receipt | TurnOrderResult | SessionFactsResult",
        ),
        summary: "Perform a bounded page, range, refresh, or point read without subscribing.",
    },
    MethodDescriptor {
        method: METHOD_WATCH_CLOSE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "WatchCloseParams",
        result_type: Some("WatchCloseResult"),
        summary: "Release a single view watch on this connection.",
    },
    MethodDescriptor {
        method: METHOD_CALL_CANCEL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "CallCancelParams",
        result_type: Some("CallCancelResult"),
        summary: "Request cancellation of a pending view/read on this connection.",
    },
    MethodDescriptor {
        method: METHOD_INPUT_SUBMIT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "Submit",
        result_type: Some("ScopedResult<InputKey, Receipt>"),
        summary: "Submit frozen user input under its business identity.",
    },
    MethodDescriptor {
        method: METHOD_INPUT_RETRY,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "InputRetryParams",
        result_type: Some("InputRetryResult"),
        summary: "Resume only missing safe retry steps for an existing input ID.",
    },
    MethodDescriptor {
        method: METHOD_INPUT_ABANDON,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "InputAbandonParams",
        result_type: Some("InputAbandonResult"),
        summary: "Durably stop local redelivery for an unresolved input ID.",
    },
    MethodDescriptor {
        method: METHOD_QUEUE_MOVE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "QueueMoveParams",
        result_type: Some("QueueMoveResult"),
        summary: "Reorder a queued draft relative to its neighbor.",
    },
    MethodDescriptor {
        method: METHOD_QUEUE_EDIT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "QueueEditParams",
        result_type: Some("QueueEditResult"),
        summary: "Acquire, renew, save full editable composer content, or release a queue edit lease.",
    },
    MethodDescriptor {
        method: METHOD_QUEUE_PROMOTE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "QueuePromoteParams",
        result_type: Some("QueuePromoteResult"),
        summary: "Promote a queued row under its original inputId, optionally interrupting the observed active turn without pausing the queue.",
    },
    MethodDescriptor {
        method: METHOD_QUEUE_WITHDRAW,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "QueueWithdrawParams",
        result_type: Some("QueueWithdrawResult"),
        summary: "Withdraw a queued row and report withdrawn, started, or unconfirmed.",
    },
    MethodDescriptor {
        method: METHOD_INTERACTION_RESPOND,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "InteractionRespondParams",
        result_type: Some("InteractionRespondResult"),
        summary: "Answer a pending interaction request using an opaque server-issued binding token.",
    },
    MethodDescriptor {
        method: METHOD_INTERACTION_HOLD,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "InteractionHoldParams",
        result_type: Some("InteractionHoldResult"),
        summary: "Pause auto-resolve countdown for a pending interaction using an opaque server-issued binding token.",
    },
    MethodDescriptor {
        method: METHOD_DRAFT_SAVE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DraftSaveParams",
        result_type: Some("DraftSaveResult"),
        summary: "Save a versioned composer draft for a session target.",
    },
    MethodDescriptor {
        method: METHOD_DRAFT_CLEAR,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DraftClearParams",
        result_type: Some("DraftClearResult"),
        summary: "Clear a versioned composer draft for a session target.",
    },
    MethodDescriptor {
        method: METHOD_TURN_STOP,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "StopTurn",
        result_type: Some("ScopedResult<StopTurn, StopOutcome>"),
        summary: "Request cancellation of the observed active turn.",
    },
    MethodDescriptor {
        method: METHOD_ATTACHMENT_STAGE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AttachmentStageParams",
        result_type: Some("AttachmentUploadState | AttachmentList | AttachmentOriginal"),
        summary: "Stage, upload, inspect, or list pending attachments for an input.",
    },
    MethodDescriptor {
        method: METHOD_ATTACHMENT_CANCEL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AttachmentCancelParams",
        result_type: Some("AttachmentCancelResult"),
        summary: "Cancel an unsubmitted staged attachment upload for an input.",
    },
    MethodDescriptor {
        method: METHOD_VIEW_CHANGED,
        direction: MethodDirection::ServerToClientNotification,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "Changed",
        result_type: None,
        summary: "Server->UiClient delta, dirty invalidation, or watch termination notice.",
    },
    MethodDescriptor {
        method: METHOD_VIEW_ACK,
        direction: MethodDirection::ClientToServerNotification,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "Ack",
        result_type: None,
        summary: "UiClient->Server cumulative acknowledgement of applied view deltas.",
    },
    MethodDescriptor {
        method: METHOD_SCOPE_INVALIDATED,
        direction: MethodDirection::ServerToClientNotification,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "Invalidation",
        result_type: None,
        summary: "Server->UiClient priority control notice clearing an invalidated scope.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_CREATE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionCreateParams",
        result_type: Some("SessionCreateResult"),
        summary: "Create a new session in the authorized workspace.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_RENAME,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionRenameParams",
        result_type: Some("SessionRenameResult"),
        summary: "Rename an existing session.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_SET_ARCHIVED,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionSetArchivedParams",
        result_type: Some("SessionSetArchivedResult"),
        summary: "Archive or unarchive a session.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_SET_PINNED,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionSetPinnedParams",
        result_type: Some("SessionSetPinnedResult"),
        summary: "Pin or unpin a session, optionally into a pin section.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_DELETE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionDeleteParams",
        result_type: Some("SessionDeleteResult"),
        summary: "Delete a session from the authorized workspace.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_BATCH,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionBatchParams",
        result_type: Some("SessionBatchResult"),
        summary: "Apply a bounded batch mutation across explicit session IDs.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_CREATE_TAB,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionCreateTabParams",
        result_type: Some("SessionCreateTabResult"),
        summary: "Create a direct tab session attached to a parent session.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_NEW_CHILD,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionNewChildParams",
        result_type: Some("SessionNewChildResult"),
        summary: "Create a child session under an existing parent session.",
    },
    MethodDescriptor {
        method: METHOD_NAVIGATION_MOVE_SESSION,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "NavigationMoveSessionParams",
        result_type: Some("NavigationMoveSessionResult"),
        summary: "Move or reorder a session within navigation groups.",
    },
    MethodDescriptor {
        method: METHOD_NAVIGATION_MOVE_SECTION,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "NavigationMoveSectionParams",
        result_type: Some("NavigationMoveSectionResult"),
        summary: "Reorder a navigation pin section.",
    },
    MethodDescriptor {
        method: METHOD_SETTINGS_CHANGE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SettingsChangeParams",
        result_type: Some("SettingsChangeResult"),
        summary: "Apply versioned settings updates for an authorized owner and target.",
    },
    MethodDescriptor {
        method: METHOD_SCHEDULE_SAVE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ScheduleSaveParams",
        result_type: Some("ScheduleSaveResult"),
        summary: "Create or update a scheduled task definition with CAS protection.",
    },
    MethodDescriptor {
        method: METHOD_SCHEDULE_RUN,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ScheduleRunParams",
        result_type: Some("ScheduleRunResult"),
        summary: "Trigger an immediate manual run for an existing schedule.",
    },
    MethodDescriptor {
        method: METHOD_AUTOMATION_CONFIGURE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AutomationConfigureParams",
        result_type: Some("AutomationConfigureResult"),
        summary: "Configure an automation option for a session or tab.",
    },
    MethodDescriptor {
        method: METHOD_AUTOMATION_CANCEL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AutomationCancelParams",
        result_type: Some("AutomationCancelResult"),
        summary: "Cancel an active automation wait without pausing unrelated work.",
    },
    MethodDescriptor {
        method: METHOD_PROVIDER_INSTALL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProviderInstallParams",
        result_type: Some("ProviderInstallResult"),
        summary: "Start or track installation/upgrade of a provider runtime on a machine.",
    },
    MethodDescriptor {
        method: METHOD_PROVIDER_PROBE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProviderProbeParams",
        result_type: Some("ProviderProbeResult"),
        summary: "Probe capabilities of a saved provider configuration.",
    },
    MethodDescriptor {
        method: METHOD_PROVIDER_AUTHENTICATE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProviderAuthenticateParams",
        result_type: Some("ProviderAuthenticateResult"),
        summary: "Initiate a provider authentication flow on a machine.",
    },
    MethodDescriptor {
        method: METHOD_CATALOG_CREATE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "CatalogCreateParams",
        result_type: Some("CatalogCreateResult"),
        summary: "Create a workspace catalog entry.",
    },
    MethodDescriptor {
        method: METHOD_CATALOG_UPDATE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "CatalogUpdateParams",
        result_type: Some("CatalogUpdateResult"),
        summary: "Update a workspace catalog entry with hex64 version CAS.",
    },
    MethodDescriptor {
        method: METHOD_CATALOG_DELETE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "CatalogDeleteParams",
        result_type: Some("CatalogDeleteResult"),
        summary: "Delete a workspace catalog entry with hex64 version CAS.",
    },
    MethodDescriptor {
        method: METHOD_PROJECT_ADD,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProjectAddParams",
        result_type: Some("ProjectAddResult"),
        summary: "Register a local project on a machine.",
    },
    MethodDescriptor {
        method: METHOD_PROJECT_REMOVE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProjectRemoveParams",
        result_type: Some("ProjectRemoveResult"),
        summary: "Remove a local project from a machine.",
    },
    MethodDescriptor {
        method: METHOD_PROJECT_ARCHIVE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProjectArchiveParams",
        result_type: Some("ProjectArchiveResult"),
        summary: "Archive or unarchive a local project.",
    },
    MethodDescriptor {
        method: METHOD_PROJECT_ENABLE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProjectEnableParams",
        result_type: Some("ProjectEnableResult"),
        summary: "Enable or disable a local project.",
    },
    MethodDescriptor {
        method: METHOD_PROJECT_STOP,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProjectStopParams",
        result_type: Some("ProjectStopResult"),
        summary: "Stop active background work associated with a local project.",
    },
    MethodDescriptor {
        method: METHOD_AGENT_RENAME,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AgentRenameParams",
        result_type: Some("AgentRenameResult"),
        summary: "Rename an agent configuration on a machine.",
    },
    MethodDescriptor {
        method: METHOD_AGENT_DELETE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AgentDeleteParams",
        result_type: Some("AgentDeleteResult"),
        summary: "Delete an agent configuration on a machine.",
    },
    MethodDescriptor {
        method: METHOD_AGENT_SELECT_SESSION_MODEL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AgentSelectSessionModelParams",
        result_type: Some("AgentSelectSessionModelResult"),
        summary: "Update the allowlisted agent/model selection for a session.",
    },
    MethodDescriptor {
        method: METHOD_AUTH_START,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AuthStartParams",
        result_type: Some("AuthStartResult"),
        summary: "Start a supported account sign-in or verification attempt (secret-free).",
    },
    MethodDescriptor {
        method: METHOD_AUTH_CANCEL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AuthCancelParams",
        result_type: Some("AuthCancelResult"),
        summary: "Cancel an in-flight authentication attempt on the control lane.",
    },
    MethodDescriptor {
        method: METHOD_AUTH_RETRY,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AuthRetryParams",
        result_type: Some("AuthRetryResult"),
        summary: "Recheck current account verification and directory status.",
    },
    MethodDescriptor {
        method: METHOD_AUTH_SIGN_OUT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AuthSignOutParams",
        result_type: Some("AuthSignOutResult"),
        summary: "Sign out the current account generation on the control lane.",
    },
    MethodDescriptor {
        method: METHOD_WORKSPACE_SELECT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "WorkspaceSelectParams",
        result_type: Some("WorkspaceSelectResult"),
        summary: "Select an authorized or locked workspace for the current window.",
    },
    MethodDescriptor {
        method: METHOD_WORKSPACE_CREATE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "WorkspaceCreateParams",
        result_type: Some("WorkspaceCreateResult"),
        summary: "Initiate or resume workspace creation with separated stage states.",
    },
    MethodDescriptor {
        method: METHOD_WORKSPACE_RECONNECT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "WorkspaceReconnectParams",
        result_type: Some("WorkspaceReconnectResult"),
        summary: "Start or join a reconnection check for an explicit workspace.",
    },
    MethodDescriptor {
        method: METHOD_PAIRING_START,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "PairingStartParams",
        result_type: Some("PairingStartResult"),
        summary: "Start a secret-free personal device pairing attempt.",
    },
    MethodDescriptor {
        method: METHOD_ADMISSION_DECIDE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "AdmissionDecideParams",
        result_type: Some("AdmissionDecideResult"),
        summary: "Approve or reject a member admission bound to device and key package version.",
    },
    MethodDescriptor {
        method: METHOD_MACHINE_RESOLVE_CONFLICTS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "MachineResolveConflictsParams",
        result_type: Some("MachineResolveConflictsResult"),
        summary: "Resolve owner-observed machine fork conflicts without exposing signing payloads.",
    },
    MethodDescriptor {
        method: METHOD_LEDGER_AUDIT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "LedgerAuditParams",
        result_type: Some("LedgerAuditResult"),
        summary: "Run a read-only ledger integrity and gap audit (no raw records).",
    },
    MethodDescriptor {
        method: METHOD_LEDGER_COMPARE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "LedgerCompareParams",
        result_type: Some("LedgerCompareResult"),
        summary: "Compare ledger positions and report relationship and proven prefix.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_RETRY_SYNC,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionRetrySyncParams",
        result_type: Some("SessionRetrySyncResult"),
        summary: "Repair session and history sync for the original target without resending input.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_EDIT_AND_RESEND,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionEditAndResendParams",
        result_type: Some("SessionEditAndResendResult"),
        summary: "Edit and resend the latest user turn bound by replacement ID and fingerprint.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_FORK,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionForkParams",
        result_type: Some("SessionForkResult"),
        summary: "Fork a session at a completed turn into a new destination session.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_GOAL,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionGoalParams",
        result_type: Some("SessionGoalResult"),
        summary: "Set, pause, resume, or clear the goal on an active local session.",
    },
    MethodDescriptor {
        method: METHOD_PROPOSAL_DECIDE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "ProposalDecideParams",
        result_type: Some("ProposalDecideResult"),
        summary: "Accept or dismiss a proposal card bound to its observed fingerprint.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_MARK_READ,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionMarkReadParams",
        result_type: Some("SessionMarkReadResult"),
        summary: "Mark a session read manually or through an observed tail boundary.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_MARK_UNREAD,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionMarkUnreadParams",
        result_type: Some("SessionMarkUnreadResult"),
        summary: "Mark a session unread while preserving activity time.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_ACKNOWLEDGE_FAILURE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionAcknowledgeFailureParams",
        result_type: Some("SessionAcknowledgeFailureResult"),
        summary: "Acknowledge the exact latest failure message on a session.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_SUGGEST_TITLE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionSuggestTitleParams",
        result_type: Some("SessionSuggestTitleResult"),
        summary: "Generate or cancel a title suggestion attempt for a session.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_SET_TAB_CLOSED,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionSetTabClosedParams",
        result_type: Some("SessionSetTabClosedResult"),
        summary: "Update shared tab closed visibility on a confirmed child tab.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_SET_COLLABORATION_STOPPED,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionSetCollaborationStoppedParams",
        result_type: Some("SessionSetCollaborationStoppedResult"),
        summary: "Stop or resume collaboration across a logical session tree.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_SET_PARENT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionSetParentParams",
        result_type: Some("SessionSetParentResult"),
        summary: "Reparent or explicitly detach an unarchived root session.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_SET_STATUS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionSetStatusParams",
        result_type: Some("SessionSetStatusResult"),
        summary: "Apply status mutations with observed revisions and per-item outcomes.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_UNDO_STATUS,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionUndoStatusParams",
        result_type: Some("SessionUndoStatusResult"),
        summary: "Reverse applicable unchanged items from a prior status operation.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_TERMINATE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionTerminateParams",
        result_type: Some("SessionTerminateResult"),
        summary: "Terminate an observed machine session instance on the P0 control lane.",
    },
    MethodDescriptor {
        method: METHOD_SESSION_UPSERT_TURN,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SessionUpsertTurnParams",
        result_type: Some("SessionUpsertTurnResult"),
        summary: "Idempotently insert or update one bounded Roost session turn (such as outgoing colleague request cards).",
    },
    MethodDescriptor {
        method: METHOD_DOC_OPEN,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocOpenParams",
        result_type: Some("DocOpenResult"),
        summary: "Open a scoped daily outline document handle.",
    },
    MethodDescriptor {
        method: METHOD_DOC_READ,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocReadParams",
        result_type: Some("Value"),
        summary: "Read a bounded page of an open document handle and lookup receipts.",
    },
    MethodDescriptor {
        method: METHOD_DOC_EDIT,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocEditParams",
        result_type: Some("DocEditResult"),
        summary: "Apply a receipt-backed edit using a ticket issued by doc/read.",
    },
    MethodDescriptor {
        method: METHOD_DOC_CLOSE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "DocCloseParams",
        result_type: None,
        summary: "Close an open document handle on the P0 control lane.",
    },
    MethodDescriptor {
        method: METHOD_PLUGIN_INVOKE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "PluginInvokeParams",
        result_type: Some("PluginInvokeResult"),
        summary: "Invoke a bound, versioned workspace plugin action.",
    },
    MethodDescriptor {
        method: METHOD_MACHINE_PING,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "MachinePingParams",
        result_type: Some("MachinePingResult"),
        summary: "Measure a single reachability round trip to the target machine.",
    },
    MethodDescriptor {
        method: METHOD_MACHINE_SAMPLE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "MachineSampleParams",
        result_type: Some("MachineSampleResult"),
        summary: "Request a fresh resource sample from the target machine.",
    },
    MethodDescriptor {
        method: METHOD_MACHINE_RESTART,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "MachineRestartParams",
        result_type: Some("MachineRestartResult"),
        summary: "Request a non-retried restart of the target machine.",
    },
    MethodDescriptor {
        method: METHOD_MACHINE_UPGRADE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "MachineUpgradeParams",
        result_type: Some("MachineUpgradeResult"),
        summary: "Request a generation-bound managed upgrade on the target machine.",
    },
    MethodDescriptor {
        method: METHOD_SURFACE_UPDATE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SurfaceUpdateParams",
        result_type: Some("SurfaceUpdateResult"),
        summary: "Publish or clear bounded ephemeral window visibility with server-assigned expiry.",
    },
    MethodDescriptor {
        method: METHOD_PUSH_REGISTER,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "PushRegisterParams",
        result_type: Some("PushRegisterResult"),
        summary: "Register a versioned push or live-activity binding from a trusted host.",
    },
    MethodDescriptor {
        method: METHOD_PUSH_UNREGISTER,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "PushUnregisterParams",
        result_type: Some("PushUnregisterResult"),
        summary: "Revoke a prior versioned push binding from a trusted host.",
    },
    MethodDescriptor {
        method: METHOD_SHARE_INTAKE,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::DesktopHost],
        params_type: "ShareIntakeParams",
        result_type: Some("ShareIntakeResult"),
        summary: "Accept a host-staged share manifest for an ordinary confirmed workspace.",
    },
    MethodDescriptor {
        method: METHOD_SHARE_PUBLISH,
        direction: MethodDirection::ClientToServerRequest,
        allowed_roles: &[ClientRole::UiClient],
        params_type: "SharePublishParams",
        result_type: Some("SharePublishResult"),
        summary: "Create, update, reset, revoke, or abandon a frozen outbound share.",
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

/// One native interaction. The originating connection is assigned by the
/// app server. A host must never substitute a newly focused window.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPersonalPairingParams<'a> {
    pub connection_id: &'a str,
    pub attempt_id: &'a str,
    pub workspace_id: &'a str,
    pub workspace_name: &'a str,
    pub expires_at: u64,
    #[serde(flatten)]
    pub prompt: HostPersonalPairingPrompt<'a>,
}

/// Pairing strings are for the local trusted host only. These payloads
/// deliberately have no Debug implementation.
#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostPersonalPairingPrompt<'a> {
    Show {
        pairing_string: &'a str,
        verification_code: &'a str,
    },
    Scan,
    Confirm {
        device_name: &'a str,
        verification_code: &'a str,
    },
}

/// The exact reverse call, attempt and interaction determine which reply
/// is legal. A scanned code never doubles as consent.
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum HostPersonalPairingResult {
    Shown {
        attempt_id: String,
    },
    Scanned {
        attempt_id: String,
        pairing_string: String,
    },
    Approve {
        attempt_id: String,
    },
    Decline {
        attempt_id: String,
    },
    Cancel {
        attempt_id: String,
    },
}

/// Only the server supplies the authenticated UiClient connection ID.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostTakeProjectDirectoryParams {
    pub connection_id: String,
    pub ticket: String,
}

/// Host-only response. This path must never be forwarded to the renderer.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostTakeProjectDirectoryResult {
    pub directory: String,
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

/// `desktop-workspace/event` body: one push for an observation or E2EE state update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWorkspaceEventDto {
    pub channel: String,
    pub payload: Value,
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
///
/// The canonical secret-free `pairing/start` request (`METHOD_PAIRING_START`) is narrowly
/// exempted for `UiClient` per Spec §3.2 / §6.3; all other `pairing/*` methods and case
/// variants remain strictly forbidden.
pub fn is_app_server_ui_forbidden_method(method: &str) -> bool {
    let trimmed = method.trim();
    if trimmed == METHOD_PAIRING_START {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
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

/// Explicit allowlist of `machine/rpc` sub-methods permitted for `AgentRunner`.
pub const AGENT_RUNNER_ALLOWED_MACHINE_RPC_METHODS: &[&str] = &[
    "machine/ping",
    "machine/status",
    "session/live-status",
    "session/dispatch-turn",
    "session/cancel",
    "session/steer",
];

/// Exhaustively classifies whether `role` is permitted to invoke `action`.
pub const fn is_e2ee_action_allowed_for_role(role: ClientRole, action: E2eeAction) -> bool {
    match role {
        ClientRole::UiClient => match action {
            E2eeAction::DesktopPrepareCreation
            | E2eeAction::DesktopRecordCreated
            | E2eeAction::DesktopOpen
            | E2eeAction::DesktopClose
            | E2eeAction::DesktopStatus
            | E2eeAction::DesktopRefresh
            | E2eeAction::DesktopReadIdentity
            | E2eeAction::DesktopUpgradeHalt
            | E2eeAction::DesktopIngestLedgerRecords
            | E2eeAction::DesktopLedgerView
            | E2eeAction::DesktopResetIdentity
            | E2eeAction::DesktopContentStreamsToken
            | E2eeAction::DesktopPrivate
            | E2eeAction::DesktopSeal
            | E2eeAction::DesktopOpenContent
            | E2eeAction::DesktopPrepareDispatch
            | E2eeAction::DesktopAcceptDispatchResponse
            | E2eeAction::DesktopPrepareFeatureRpc
            | E2eeAction::DesktopAcceptFeatureRpcResponse
            | E2eeAction::DesktopSignPermissionResponse
            | E2eeAction::DesktopSignScheduleDeclaration
            | E2eeAction::DesktopSignForkClaimResolution
            | E2eeAction::DesktopPrepareLocalAgent
            | E2eeAction::DesktopAdmitLocalAgent
            | E2eeAction::DesktopResetLocalAgent
            | E2eeAction::DesktopRequestAccountPairing
            | E2eeAction::DesktopAccountPairingRequest
            | E2eeAction::DesktopCancelAccountPairing
            | E2eeAction::DesktopAccountPairingCode
            | E2eeAction::DesktopInspectAccountPairing
            | E2eeAction::DesktopApproveAccountPairing
            | E2eeAction::DesktopDeclineAccountPairing
            | E2eeAction::DesktopManagementState
            | E2eeAction::DesktopUpdateKeys
            | E2eeAction::DesktopRevokeDevice
            | E2eeAction::DesktopRevokeDeviceAndRotate
            | E2eeAction::DesktopCreateMemberInvitation
            | E2eeAction::DesktopRevokeMemberInvitation
            | E2eeAction::DesktopPrepareMemberJoin
            | E2eeAction::DesktopClaimMemberJoin
            | E2eeAction::DesktopPendingMemberJoin
            | E2eeAction::DesktopCancelPendingMemberJoin
            | E2eeAction::DesktopMemberJoinRequests
            | E2eeAction::DesktopApproveMemberJoin
            | E2eeAction::DesktopRejectMemberJoin
            | E2eeAction::DesktopMemberKeyDeliveries
            | E2eeAction::DesktopRetryMemberKeyDelivery
            | E2eeAction::DesktopRemoveMember
            | E2eeAction::DesktopSetMemberRole
            | E2eeAction::DesktopTransferOwnership
            | E2eeAction::DesktopRecoveryReplacementPlan
            | E2eeAction::DesktopRecentAccountSecurityEvents
            | E2eeAction::DesktopRecoveryPasskeyAvailable
            | E2eeAction::DesktopRecoveryPasskeyDefaultLabel
            | E2eeAction::DesktopCreateRecoveryVault
            | E2eeAction::DesktopSaveRecoveryVaultFile
            | E2eeAction::DesktopSetRecoveryPassword
            | E2eeAction::DesktopRemoveRecoveryPassword
            | E2eeAction::DesktopSetupWorkspaceRecovery
            | E2eeAction::DesktopSetupRecoveryForWorkspaces
            | E2eeAction::DesktopListRecoveryPasskeys
            | E2eeAction::DesktopAddRecoveryPasskey
            | E2eeAction::DesktopRemoveRecoveryPasskey
            | E2eeAction::DesktopBeginRecoveryReplacement
            | E2eeAction::DesktopReplaceRecoveryVault
            | E2eeAction::DesktopContinueRecoveryReplacement
            | E2eeAction::DesktopAbandonRecoveryReplacement
            | E2eeAction::DesktopInspectRecoveryFile
            | E2eeAction::DesktopRestoreFromRecoveryFile
            | E2eeAction::DesktopReadMachineSharing
            | E2eeAction::DesktopUpdateMachineSharing
            | E2eeAction::DesktopBeginRemoteMachinePairing
            | E2eeAction::DesktopInspectRemoteMachinePairing
            | E2eeAction::DesktopApproveRemoteMachinePairing
            | E2eeAction::DesktopCancelRemoteMachinePairing => true,
            E2eeAction::PinSecurityMode
            | E2eeAction::Status
            | E2eeAction::GetState
            | E2eeAction::CreateGroup
            | E2eeAction::SyncLedger
            | E2eeAction::SyncEnvelopes
            | E2eeAction::PairInitiate
            | E2eeAction::PairApprove
            | E2eeAction::PairComplete
            | E2eeAction::PairListPending
            | E2eeAction::PairWithdraw
            | E2eeAction::PairDecline
            | E2eeAction::InviteMember
            | E2eeAction::AdmitMember
            | E2eeAction::RotateEpoch
            | E2eeAction::ResumePendingRotations
            | E2eeAction::RevokeDevice
            | E2eeAction::RemoveMember
            | E2eeAction::ListDevices
            | E2eeAction::WriteDeviceNote
            | E2eeAction::ExportNotificationKeys
            | E2eeAction::RpcSecretSend
            | E2eeAction::AgentConfig
            | E2eeAction::VaultCreate
            | E2eeAction::VaultUnlock
            | E2eeAction::VaultAddSlot
            | E2eeAction::VaultRemoveSlot
            | E2eeAction::RewrapKek
            | E2eeAction::Lock
            | E2eeAction::Unlock
            | E2eeAction::CompletePendingWipe
            | E2eeAction::ResetRevokedIdentity
            | E2eeAction::SecurityCode => false,
        },
        ClientRole::DesktopHost => match action {
            E2eeAction::PinSecurityMode
            | E2eeAction::Status
            | E2eeAction::GetState
            | E2eeAction::CreateGroup
            | E2eeAction::SyncLedger
            | E2eeAction::SyncEnvelopes
            | E2eeAction::PairInitiate
            | E2eeAction::PairApprove
            | E2eeAction::PairComplete
            | E2eeAction::PairListPending
            | E2eeAction::PairWithdraw
            | E2eeAction::PairDecline
            | E2eeAction::InviteMember
            | E2eeAction::AdmitMember
            | E2eeAction::RotateEpoch
            | E2eeAction::ResumePendingRotations
            | E2eeAction::RevokeDevice
            | E2eeAction::RemoveMember
            | E2eeAction::ListDevices
            | E2eeAction::WriteDeviceNote
            | E2eeAction::ExportNotificationKeys
            | E2eeAction::RpcSecretSend
            | E2eeAction::AgentConfig
            | E2eeAction::VaultCreate
            | E2eeAction::VaultUnlock
            | E2eeAction::VaultAddSlot
            | E2eeAction::VaultRemoveSlot
            | E2eeAction::RewrapKek
            | E2eeAction::Lock
            | E2eeAction::Unlock
            | E2eeAction::CompletePendingWipe
            | E2eeAction::SecurityCode
            | E2eeAction::DesktopPrepareCreation
            | E2eeAction::DesktopRecordCreated
            | E2eeAction::DesktopOpen
            | E2eeAction::DesktopClose
            | E2eeAction::DesktopStatus
            | E2eeAction::DesktopRefresh
            | E2eeAction::DesktopReadIdentity
            | E2eeAction::DesktopUpgradeHalt
            | E2eeAction::DesktopIngestLedgerRecords
            | E2eeAction::DesktopLedgerView
            | E2eeAction::DesktopResetIdentity
            | E2eeAction::DesktopContentStreamsToken
            | E2eeAction::DesktopPrivate
            | E2eeAction::DesktopSeal
            | E2eeAction::DesktopOpenContent
            | E2eeAction::DesktopPrepareDispatch
            | E2eeAction::DesktopAcceptDispatchResponse
            | E2eeAction::DesktopPrepareFeatureRpc
            | E2eeAction::DesktopAcceptFeatureRpcResponse
            | E2eeAction::DesktopSignPermissionResponse
            | E2eeAction::DesktopSignScheduleDeclaration
            | E2eeAction::DesktopSignForkClaimResolution
            | E2eeAction::DesktopPrepareLocalAgent
            | E2eeAction::DesktopAdmitLocalAgent
            | E2eeAction::DesktopResetLocalAgent
            | E2eeAction::DesktopRequestAccountPairing
            | E2eeAction::DesktopAccountPairingRequest
            | E2eeAction::DesktopCancelAccountPairing
            | E2eeAction::DesktopAccountPairingCode
            | E2eeAction::DesktopInspectAccountPairing
            | E2eeAction::DesktopApproveAccountPairing
            | E2eeAction::DesktopDeclineAccountPairing
            | E2eeAction::DesktopManagementState
            | E2eeAction::DesktopUpdateKeys
            | E2eeAction::DesktopRevokeDevice
            | E2eeAction::DesktopRevokeDeviceAndRotate
            | E2eeAction::DesktopCreateMemberInvitation
            | E2eeAction::DesktopRevokeMemberInvitation
            | E2eeAction::DesktopPrepareMemberJoin
            | E2eeAction::DesktopClaimMemberJoin
            | E2eeAction::DesktopPendingMemberJoin
            | E2eeAction::DesktopCancelPendingMemberJoin
            | E2eeAction::DesktopMemberJoinRequests
            | E2eeAction::DesktopApproveMemberJoin
            | E2eeAction::DesktopRejectMemberJoin
            | E2eeAction::DesktopMemberKeyDeliveries
            | E2eeAction::DesktopRetryMemberKeyDelivery
            | E2eeAction::DesktopRemoveMember
            | E2eeAction::DesktopSetMemberRole
            | E2eeAction::DesktopTransferOwnership
            | E2eeAction::DesktopRecoveryReplacementPlan
            | E2eeAction::DesktopRecentAccountSecurityEvents
            | E2eeAction::DesktopRecoveryPasskeyAvailable
            | E2eeAction::DesktopRecoveryPasskeyDefaultLabel
            | E2eeAction::DesktopCreateRecoveryVault
            | E2eeAction::DesktopSaveRecoveryVaultFile
            | E2eeAction::DesktopSetRecoveryPassword
            | E2eeAction::DesktopRemoveRecoveryPassword
            | E2eeAction::DesktopSetupWorkspaceRecovery
            | E2eeAction::DesktopSetupRecoveryForWorkspaces
            | E2eeAction::DesktopListRecoveryPasskeys
            | E2eeAction::DesktopAddRecoveryPasskey
            | E2eeAction::DesktopRemoveRecoveryPasskey
            | E2eeAction::DesktopBeginRecoveryReplacement
            | E2eeAction::DesktopReplaceRecoveryVault
            | E2eeAction::DesktopContinueRecoveryReplacement
            | E2eeAction::DesktopAbandonRecoveryReplacement
            | E2eeAction::DesktopInspectRecoveryFile
            | E2eeAction::DesktopRestoreFromRecoveryFile
            | E2eeAction::DesktopReadMachineSharing
            | E2eeAction::DesktopUpdateMachineSharing
            | E2eeAction::DesktopBeginRemoteMachinePairing
            | E2eeAction::DesktopInspectRemoteMachinePairing
            | E2eeAction::DesktopApproveRemoteMachinePairing
            | E2eeAction::DesktopCancelRemoteMachinePairing => true,
            E2eeAction::ResetRevokedIdentity => false,
        },
        ClientRole::AgentRunner => false,
    }
}

/// Enforces role-based E2EE action allowlisting (`export_notification_keys` is `DesktopHost`-only).
pub fn authorize_e2ee_action(role: ClientRole, action: &str) -> PortResult<()> {
    if action.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee action must not be empty",
        ));
    }
    let allowed = E2eeAction::parse_wire(action)
        .is_some_and(|parsed| is_e2ee_action_allowed_for_role(role, parsed));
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
        ClientCommandDto::Extended {
            namespace, action, ..
        } => {
            if namespace == "desktopWorkspace" {
                Ok(())
            } else {
                Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "UiClient is forbidden from extended namespace '{namespace}' action '{action}'"
                    ),
                ))
            }
        }
        ClientCommandDto::Auth { .. }
        | ClientCommandDto::Workspace { .. }
        | ClientCommandDto::Session { .. }
        | ClientCommandDto::History { .. }
        | ClientCommandDto::Project { .. }
        | ClientCommandDto::Schedule { .. }
        | ClientCommandDto::Automation { .. }
        | ClientCommandDto::Machine { .. } => Err(PortError::new(
            PortErrorKind::Forbidden,
            "UiClient is forbidden from non-desktop client/execute domain",
        )),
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
