#![forbid(unsafe_code)]

//! Single source of truth for the bidirectional Lody app-server JSON-RPC 2.0
//! wire protocol, 3-step handshake state machine, binary frame header codec,
//! and three-role isolation policy.
//!
//! This crate intentionally performs zero I/O and imports no async runtime.

pub mod cloud_commands;
pub mod commands;
pub mod ext_commands;
pub mod frame;
pub mod handshake;
pub mod jsonrpc;
pub mod methods;
pub mod navigation;
pub mod next;
pub mod next_error_map;
pub mod session_commands;
pub mod workspace_commands;
pub use frame::{
    CAS_BYPASS_THRESHOLD_BYTES, CasBlobRef, HybridFrameHeader, MAX_ACTIVE_REASSEMBLY_STREAMS,
    MAX_REASSEMBLED_MESSAGE_BYTES, MAX_WIRE_FRAME_HEADER_BYTES, MAX_WIRE_FRAME_PAYLOAD_BYTES,
    OUTBOUND_BYTE_BUDGET_BYTES, OUTBOUND_MESSAGE_BUDGET, ReassembledWireMessage, WIRE_FLAG_CAS_REF,
    WIRE_FLAG_COMPRESSED, WIRE_FLAG_CONTINUATION, WIRE_FLAG_CREDIT_ACK, WIRE_FLAG_FIN,
    WIRE_FLAGS_KNOWN_MASK, WIRE_FRAME_HEADER_BYTES, WireFrame, WireFrameKind, WireFrameReassembler,
    WirePriority, split_into_wire_chunks,
};
pub use handshake::{
    APP_PROTOCOL_NAME, APP_PROTOCOL_VERSION, ClientRole, HandshakePhase, HandshakeState,
    InitializeParams, InitializeRequest, InitializeResult, InitializedNotification,
    METHOD_INITIALIZE, METHOD_INITIALIZED, METHOD_INITIALIZED_LEGACY, RunnerInvocationScope,
    ServerHandshakeInfo,
};
pub use jsonrpc::{
    JSONRPC_VERSION, JsonRpcError, JsonRpcFrame, JsonRpcNotification, JsonRpcRequest,
    JsonRpcResponse, RequestId, error_codes,
};
pub use methods::{
    AGENT_RUNNER_ALLOWED_MACHINE_RPC_METHODS, APP_SERVER_UI_FORBIDDEN_METHODS,
    ActiveConnectionSnapshot, ClientCommandDto, ClientExecuteParams, ClientExecuteResult,
    ClientReplyDto, DESKTOP_HOST_ALLOWED_E2EE_ACTIONS, DaemonDebugSnapshot,
    DaemonDebugSnapshotParams, DaemonStartParams, DaemonStatusParams, DaemonStatusResult,
    DaemonStopParams, DaemonStopResult, DesktopWorkspaceEventDto, FileResolveLocalParams,
    FileResolveLocalResult, HostAuthTokenParams, HostAuthTokenResult, HostKekUnwrapParams,
    HostKekUnwrapResult, HostKekWrapParams, HostKekWrapResult, HostPasskeyAssertParams,
    HostPasskeyAssertResult, HostPersonalPairingParams, HostPersonalPairingPrompt,
    HostPersonalPairingResult, HostPreemptedNotification, HostRecoveryFileDialogParams,
    HostRecoveryFileDialogResult, HostTakeProjectDirectoryParams, HostTakeProjectDirectoryResult,
    METHOD_ADMISSION_DECIDE, METHOD_AGENT_DELETE, METHOD_AGENT_RENAME, METHOD_AGENT_RESTART,
    METHOD_AGENT_SELECT_SESSION_MODEL, METHOD_AGENT_START, METHOD_AGENT_STATUS, METHOD_AGENT_STOP,
    METHOD_ATTACHMENT_CANCEL, METHOD_ATTACHMENT_STAGE, METHOD_AUTH_CANCEL, METHOD_AUTH_RETRY,
    METHOD_AUTH_SIGN_OUT, METHOD_AUTH_START, METHOD_AUTOMATION_CANCEL, METHOD_AUTOMATION_CONFIGURE,
    METHOD_CALL_CANCEL, METHOD_CATALOG, METHOD_CATALOG_CREATE, METHOD_CATALOG_DELETE,
    METHOD_CATALOG_UPDATE, METHOD_CLIENT_EXECUTE, METHOD_DAEMON_DEBUG_SNAPSHOT,
    METHOD_DAEMON_START, METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP, METHOD_DESKTOP_WORKSPACE_EVENT,
    METHOD_DOC_CLOSE, METHOD_DOC_EDIT, METHOD_DOC_OPEN, METHOD_DOC_READ, METHOD_DRAFT_CLEAR,
    METHOD_DRAFT_SAVE, METHOD_E2EE_APPROVE_DEVICE, METHOD_E2EE_EXPORT_PRIVATE_KEY,
    METHOD_E2EE_PAIR_DEVICE, METHOD_E2EE_READ_KEK, METHOD_E2EE_READ_MACHINE_CREDENTIALS,
    METHOD_E2EE_RECOVER_VAULT, METHOD_E2EE_UNWRAP_KEK, METHOD_E2EE_WRAP_KEK,
    METHOD_FILE_RESOLVE_LOCAL, METHOD_HOST_AUTH_TOKEN, METHOD_HOST_KEK_UNWRAP,
    METHOD_HOST_KEK_WRAP, METHOD_HOST_NEXT_PERSONAL_PAIRING, METHOD_HOST_PASSKEY_ASSERT,
    METHOD_HOST_PREEMPTED, METHOD_HOST_RECOVERY_FILE_DIALOG, METHOD_HOST_TAKE_PROJECT_DIRECTORY,
    METHOD_INPUT_ABANDON, METHOD_INPUT_RETRY, METHOD_INPUT_SUBMIT, METHOD_INTERACTION_HOLD,
    METHOD_INTERACTION_RESPOND, METHOD_LEDGER_AUDIT, METHOD_LEDGER_COMPARE, METHOD_MACHINE_PING,
    METHOD_MACHINE_RESOLVE_CONFLICTS, METHOD_MACHINE_RESTART, METHOD_MACHINE_RPC,
    METHOD_MACHINE_SAMPLE, METHOD_MACHINE_UPGRADE, METHOD_MCP_CALL_TOOL, METHOD_MCP_INITIALIZE,
    METHOD_MCP_LIST_TOOLS, METHOD_NAVIGATION_MOVE_SECTION, METHOD_NAVIGATION_MOVE_SESSION,
    METHOD_PAIRING_START, METHOD_PLUGIN_INVOKE, METHOD_PREVIEW_ENDPOINT_REPORT,
    METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_STATUS, METHOD_PROJECT_ADD,
    METHOD_PROJECT_ARCHIVE, METHOD_PROJECT_ENABLE, METHOD_PROJECT_REMOVE, METHOD_PROJECT_STOP,
    METHOD_PROPOSAL_DECIDE, METHOD_PROVIDER_AUTHENTICATE, METHOD_PROVIDER_INSTALL,
    METHOD_PROVIDER_PROBE, METHOD_PUSH_REGISTER, METHOD_PUSH_UNREGISTER, METHOD_QUEUE_EDIT,
    METHOD_QUEUE_MOVE, METHOD_QUEUE_PROMOTE, METHOD_QUEUE_WITHDRAW, METHOD_RUNNER_MINT_TOKEN,
    METHOD_RUNTIME_NETWORK_CHANGED, METHOD_RUNTIME_RESUME, METHOD_RUNTIME_SUSPEND,
    METHOD_RUNTIME_TRIM_MEMORY, METHOD_SCHEDULE_RUN, METHOD_SCHEDULE_SAVE,
    METHOD_SCOPE_INVALIDATED, METHOD_SERVER_SHUTDOWN, METHOD_SESSION_ACKNOWLEDGE_FAILURE,
    METHOD_SESSION_BATCH, METHOD_SESSION_CALL_TOOL, METHOD_SESSION_CREATE,
    METHOD_SESSION_CREATE_TAB, METHOD_SESSION_DELETE, METHOD_SESSION_EDIT_AND_RESEND,
    METHOD_SESSION_FORK, METHOD_SESSION_GOAL, METHOD_SESSION_MARK_READ, METHOD_SESSION_MARK_UNREAD,
    METHOD_SESSION_NEW_CHILD, METHOD_SESSION_RENAME, METHOD_SESSION_RETRY_SYNC,
    METHOD_SESSION_SET_ARCHIVED, METHOD_SESSION_SET_COLLABORATION_STOPPED,
    METHOD_SESSION_SET_PARENT, METHOD_SESSION_SET_PINNED, METHOD_SESSION_SET_STATUS,
    METHOD_SESSION_SET_TAB_CLOSED, METHOD_SESSION_SUGGEST_TITLE, METHOD_SESSION_TERMINATE,
    METHOD_SESSION_UNDO_STATUS, METHOD_SESSION_UPSERT_TURN, METHOD_SETTINGS_CHANGE,
    METHOD_SHARE_INTAKE, METHOD_SHARE_PUBLISH, METHOD_SURFACE_UPDATE, METHOD_TURN_STOP,
    METHOD_UI_MINT_TOKEN, METHOD_VIEW_ACK, METHOD_VIEW_CHANGED, METHOD_VIEW_READ,
    METHOD_VIEW_WATCH, METHOD_WATCH_CLOSE, METHOD_WORKSPACE_ATTACH, METHOD_WORKSPACE_CREATE,
    METHOD_WORKSPACE_DETACH, METHOD_WORKSPACE_RECONNECT, METHOD_WORKSPACE_SELECT, MachineRpcParams,
    MachineRpcResult, McpCallToolParams, McpCallToolResult, McpListToolsParams, McpListToolsResult,
    McpToolDescriptor, MethodDescriptor, MethodDirection, NEXT_HOST_CAPABILITY,
    PreviewEndpointInfo, PreviewEndpointReportParams, PreviewEndpointReportResult,
    PreviewEndpointRevokeParams, PreviewEndpointRevokeResult, PreviewEndpointStatusParams,
    PreviewEndpointStatusResult, RecentDiagnosticEvent, RunnerMintTokenParams,
    RunnerMintTokenResult, ServerShutdownDisposition, ServerShutdownParams, ServerShutdownReason,
    ServerShutdownResult, SessionCallToolParams, SessionCallToolResult, SyncLogFileEntry,
    UI_CLIENT_ALLOWED_E2EE_ACTIONS, UiMintTokenParams, UiMintTokenResult,
    authorize_agent_runner_machine_rpc, authorize_e2ee_action, authorize_role_method,
    authorize_ui_client_command, authorize_wire_frame, is_app_server_ui_forbidden_method,
    is_canonical_ui_control_method, is_canonical_ui_method, is_e2ee_action_allowed_for_role,
    is_handshake_method, is_next_host_method,
};

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{PortErrorKind, WorkspaceId};

    #[test]
    fn handshake_enforces_three_steps_and_immutable_role_binding() {
        let mut hs = HandshakeState::new();
        assert!(!hs.is_ready());
        assert_eq!(hs.bound_role(), None);
        assert_eq!(
            hs.require_ready().unwrap_err().kind,
            PortErrorKind::Conflict
        );

        let premature = InitializedNotification::new(APP_PROTOCOL_VERSION, ClientRole::UiClient);
        assert!(hs.accept_initialized(&premature).is_err());

        let bad_ver = InitializeParams {
            protocol_version: APP_PROTOCOL_VERSION + 7,
            role: ClientRole::DesktopHost,
            token: "sec".to_string(),
            client_instance_id: "electron-main-1".to_string(),
            invocation_token: None,
            capabilities: vec![],
            client_name: None,
            client_version: None,
            resume_connection_id: None,
            last_ack_id: None,
        };
        assert_eq!(
            hs.accept_initialize(
                &bad_ver,
                ServerHandshakeInfo {
                    server_name: "lody-app-server".to_string(),
                    server_version: "0.1.0".to_string(),
                    connection_epoch: 1,
                    assigned_connection_id: "conn-1".to_string(),
                    capabilities: vec![],
                    bound_scope: None,
                },
            )
            .unwrap_err()
            .kind,
            PortErrorKind::InvalidInput
        );

        let req = InitializeParams {
            protocol_version: APP_PROTOCOL_VERSION,
            role: ClientRole::DesktopHost,
            token: "sec".to_string(),
            client_instance_id: "electron-main-1".to_string(),
            invocation_token: None,
            capabilities: vec!["ws-uds".to_string()],
            client_name: Some("electron".to_string()),
            client_version: Some("1.0.0".to_string()),
            resume_connection_id: None,
            last_ack_id: None,
        };
        let res = hs
            .accept_initialize(
                &req,
                ServerHandshakeInfo {
                    server_name: "lody-app-server".to_string(),
                    server_version: "0.1.0".to_string(),
                    connection_epoch: 42,
                    assigned_connection_id: "conn-42".to_string(),
                    capabilities: vec![APP_PROTOCOL_NAME.to_string()],
                    bound_scope: None,
                },
            )
            .expect("step 1->2");
        assert_eq!(res.role, ClientRole::DesktopHost);
        assert_eq!(res.connection_epoch, 42);
        assert!(!hs.is_ready());
        assert_eq!(hs.bound_role(), None);
        assert!(hs.require_ready().is_err());

        // Duplicate initialize rejected.
        assert!(
            hs.accept_initialize(
                &req,
                ServerHandshakeInfo {
                    server_name: "lody-app-server".to_string(),
                    server_version: "0.1.0".to_string(),
                    connection_epoch: 43,
                    assigned_connection_id: "conn-43".to_string(),
                    capabilities: vec![],
                    bound_scope: None,
                },
            )
            .is_err()
        );

        // Role mismatch on step 3 rejected.
        let wrong_role = InitializedNotification::new(APP_PROTOCOL_VERSION, ClientRole::UiClient);
        assert!(hs.accept_initialized(&wrong_role).is_err());

        // Matching step 3 completes handshake and binds role immutably.
        let done = InitializedNotification::new(APP_PROTOCOL_VERSION, ClientRole::DesktopHost);
        let bound = hs.accept_initialized(&done).expect("step 3 completes");
        assert_eq!(bound, ClientRole::DesktopHost);
        assert!(hs.is_ready());
        assert_eq!(hs.bound_role(), Some(ClientRole::DesktopHost));
        assert_eq!(hs.require_ready().unwrap(), ClientRole::DesktopHost);
    }

    #[test]
    fn role_isolation_matrix_rejects_cross_role_and_ui_forbidden_calls_and_removed_aliases() {
        // DesktopHost allowed vs forbidden (and removed aliases rejected)
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_UI_MINT_TOKEN).is_ok());
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_DAEMON_STATUS).is_ok());
        assert!(authorize_role_method(ClientRole::DesktopHost, "daemon.status").is_err());
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_SERVER_SHUTDOWN).is_ok());
        assert!(authorize_role_method(ClientRole::DesktopHost, "server.shutdown").is_err());
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_CLIENT_EXECUTE).is_err());
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_MCP_CALL_TOOL).is_err());

        // UiClient allowed vs forbidden
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_CLIENT_EXECUTE).is_ok());
        assert!(authorize_role_method(ClientRole::UiClient, "doc-bridge/open").is_err());
        assert!(authorize_role_method(ClientRole::UiClient, "client/subscribe-events").is_err());
        assert!(authorize_role_method(ClientRole::UiClient, "profile/switch").is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_DAEMON_STOP).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_SERVER_SHUTDOWN).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_MCP_LIST_TOOLS).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_SESSION_CALL_TOOL).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_HOST_KEK_UNWRAP).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, "e2ee/read-kek").is_err());

        // UiClient entry-point narrowing inside client/execute
        let desktop_ws_cmd = ClientCommandDto::Extended {
            namespace: "desktopWorkspace".to_string(),
            action: "available".to_string(),
            schema_version: 1,
            payload: serde_json::json!({}),
        };
        assert!(authorize_ui_client_command(&desktop_ws_cmd).is_ok());

        for disallowed_cmd in [
            ClientCommandDto::Auth {
                action: "current_token_status".to_string(),
                payload: serde_json::json!({}),
            },
            ClientCommandDto::Workspace {
                action: "sync".to_string(),
                workspace_id: Some(WorkspaceId("ws-1".to_string())),
                payload: serde_json::json!({}),
            },
            ClientCommandDto::Session {
                action: "list".to_string(),
                workspace_id: WorkspaceId("ws-1".to_string()),
                session_id: None,
                turn_id: None,
                payload: serde_json::json!({}),
            },
            ClientCommandDto::Machine {
                action: "read_presence".to_string(),
                workspace_id: None,
                machine_id: None,
                payload: serde_json::json!({}),
            },
            ClientCommandDto::Extended {
                namespace: "today".to_string(),
                action: "open_page".to_string(),
                schema_version: 1,
                payload: serde_json::json!({}),
            },
            ClientCommandDto::E2ee {
                action: "rewrap_kek".to_string(),
                workspace_id: WorkspaceId("ws-1".to_string()),
                payload: serde_json::json!({}),
            },
            ClientCommandDto::E2ee {
                action: "get_state".to_string(),
                workspace_id: WorkspaceId("ws-1".to_string()),
                payload: serde_json::json!({}),
            },
        ] {
            assert_eq!(
                authorize_ui_client_command(&disallowed_cmd)
                    .unwrap_err()
                    .kind,
                PortErrorKind::Forbidden,
                "UiClient must reject non-desktop command {disallowed_cmd:?}"
            );
        }

        let leak_kek = ClientCommandDto::E2ee {
            action: "read_kek".to_string(),
            workspace_id: WorkspaceId("ws-1".to_string()),
            payload: serde_json::json!({}),
        };
        assert_eq!(
            authorize_ui_client_command(&leak_kek).unwrap_err().kind,
            PortErrorKind::Forbidden
        );

        let leak_cred = ClientCommandDto::Machine {
            action: "credentials/read".to_string(),
            workspace_id: None,
            machine_id: None,
            payload: serde_json::json!({}),
        };
        assert_eq!(
            authorize_ui_client_command(&leak_cred).unwrap_err().kind,
            PortErrorKind::Forbidden
        );

        // AgentRunner allowed vs forbidden (no aliases or wildcard prefixes)
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_MACHINE_RPC).is_ok());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_MCP_CALL_TOOL).is_ok());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_SESSION_CALL_TOOL).is_ok());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_FILE_RESOLVE_LOCAL).is_ok());
        assert!(
            authorize_role_method(ClientRole::AgentRunner, METHOD_PREVIEW_ENDPOINT_REPORT).is_ok()
        );
        assert!(authorize_role_method(ClientRole::AgentRunner, "mcp/tools/list").is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, "mcp/tools/call").is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, "mcp/unknown").is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, "preview-endpoint-report").is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_CLIENT_EXECUTE).is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_UI_MINT_TOKEN).is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_SERVER_SHUTDOWN).is_err());
        assert!(authorize_agent_runner_machine_rpc("session/live-status").is_ok());
        assert!(authorize_agent_runner_machine_rpc("server/shutdown").is_err());
        assert!(authorize_agent_runner_machine_rpc("server.shutdown").is_err());
        assert!(authorize_agent_runner_machine_rpc("e2ee/pair").is_err());
        assert!(authorize_agent_runner_machine_rpc("permission/approve").is_err());
        assert!(authorize_agent_runner_machine_rpc("host/kek-unwrap").is_err());
        assert!(authorize_agent_runner_machine_rpc("local-project/control").is_err());
        assert!(authorize_agent_runner_machine_rpc("machine/upgrade").is_err());

        // daemon/debug-snapshot is open to all three authenticated roles.
        assert!(
            authorize_role_method(ClientRole::DesktopHost, METHOD_DAEMON_DEBUG_SNAPSHOT).is_ok()
        );
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_DAEMON_DEBUG_SNAPSHOT).is_ok());
        assert!(
            authorize_role_method(ClientRole::AgentRunner, METHOD_DAEMON_DEBUG_SNAPSHOT).is_ok()
        );
        assert!(authorize_agent_runner_machine_rpc("daemon/debug-snapshot").is_err());

        // 18B wire frame authorization
        assert!(authorize_wire_frame(ClientRole::UiClient, WireFrameKind::DocLocalUpdate).is_err());
        assert!(
            authorize_wire_frame(ClientRole::AgentRunner, WireFrameKind::DocLocalUpdate).is_err()
        );
    }

    #[test]
    fn method_catalog_is_single_source_of_truth_for_role_authorization_and_error_codes_align() {
        use lody_ports::ErrorCode;
        use std::collections::BTreeSet;

        let mut seen_methods = BTreeSet::new();
        for desc in METHOD_CATALOG {
            assert!(
                seen_methods.insert(desc.method),
                "duplicate method in METHOD_CATALOG: {}",
                desc.method
            );
            assert!(!desc.allowed_roles.is_empty());
            for role in [
                ClientRole::DesktopHost,
                ClientRole::UiClient,
                ClientRole::AgentRunner,
            ] {
                let res = authorize_role_method(role, desc.method);
                let expected_allowed = matches!(
                    desc.direction,
                    MethodDirection::ClientToServerRequest
                        | MethodDirection::ClientToServerNotification
                ) && !is_handshake_method(desc.method)
                    && desc.allowed_roles.contains(&role);
                assert_eq!(
                    res.is_ok(),
                    expected_allowed,
                    "authorize_role_method({role:?}, {}) mismatch",
                    desc.method
                );
            }
        }

        let mut seen_forbidden = BTreeSet::new();
        for &forbidden in APP_SERVER_UI_FORBIDDEN_METHODS {
            assert!(
                seen_forbidden.insert(forbidden),
                "duplicate forbidden method: {forbidden}"
            );
            for role in [
                ClientRole::DesktopHost,
                ClientRole::UiClient,
                ClientRole::AgentRunner,
            ] {
                assert!(
                    authorize_role_method(role, forbidden).is_err(),
                    "forbidden method '{forbidden}' must be rejected for {role:?}"
                );
            }
        }

        for &code in ErrorCode::ALL {
            let rpc = code.app_rpc_code();
            assert_ne!(rpc, error_codes::METHOD_NOT_FOUND);
        }
        assert_eq!(ErrorCode::NotFound.app_rpc_code(), error_codes::NOT_FOUND);
        assert_eq!(
            ErrorCode::InvalidInput.app_rpc_code(),
            error_codes::INVALID_PARAMS
        );
        assert_eq!(
            ErrorCode::Unauthorized.app_rpc_code(),
            error_codes::UNAUTHORIZED
        );
        assert_eq!(ErrorCode::Forbidden.app_rpc_code(), error_codes::FORBIDDEN);
        assert_eq!(ErrorCode::Conflict.app_rpc_code(), error_codes::CONFLICT);
        assert_eq!(
            ErrorCode::SessionArchived.app_rpc_code(),
            error_codes::CONFLICT
        );
        assert_eq!(
            ErrorCode::UpstreamUnavailable.app_rpc_code(),
            error_codes::UNAVAILABLE
        );
        assert_eq!(ErrorCode::RateLimited.app_rpc_code(), error_codes::BUSY);
        assert_eq!(ErrorCode::Timeout.app_rpc_code(), error_codes::TIMEOUT);
        assert_eq!(
            ErrorCode::Internal.app_rpc_code(),
            error_codes::INTERNAL_ERROR
        );

        // Wire protocol & error-code constants stay aligned with TS / runtime expectations.
        assert_eq!(APP_PROTOCOL_NAME, "lody-app-protocol");
        assert_eq!(APP_PROTOCOL_VERSION, 1);
        assert_eq!(WIRE_FRAME_HEADER_BYTES, 18);
        assert_eq!(MAX_WIRE_FRAME_HEADER_BYTES, 16 * 1024);
        assert_eq!(MAX_WIRE_FRAME_PAYLOAD_BYTES, 64 * 1024);
        assert_eq!(MAX_REASSEMBLED_MESSAGE_BYTES, 16 * 1024 * 1024);
        assert_eq!(MAX_ACTIVE_REASSEMBLY_STREAMS, 256);
        assert_eq!(OUTBOUND_BYTE_BUDGET_BYTES, 16 * 1024 * 1024);
        assert_eq!(OUTBOUND_MESSAGE_BUDGET, 4096);
        assert_eq!(CAS_BYPASS_THRESHOLD_BYTES, 1024 * 1024);
        assert_eq!(error_codes::NOT_INITIALIZED, -32000);
        assert_eq!(error_codes::BUSY, -32001);
        assert_eq!(error_codes::FORBIDDEN, -32002);
        assert_eq!(error_codes::TIMEOUT, -32003);
        assert_eq!(error_codes::CONFLICT, -32004);
        assert_eq!(error_codes::UNAVAILABLE, -32005);
        assert_eq!(error_codes::UNAUTHORIZED, -32006);
        assert_eq!(error_codes::PAYLOAD_TOO_LARGE, -32007);
        assert_eq!(error_codes::NOT_FOUND, -32008);
        assert_eq!(error_codes::CANCELLED, -32009);
    }

    #[test]
    fn canonical_ui_methods_are_cataloged_permitted_and_role_isolated() {
        let all = [
            METHOD_WORKSPACE_ATTACH,
            METHOD_WORKSPACE_DETACH,
            METHOD_VIEW_WATCH,
            METHOD_VIEW_READ,
            METHOD_WATCH_CLOSE,
            METHOD_CALL_CANCEL,
            METHOD_INPUT_SUBMIT,
            METHOD_TURN_STOP,
            METHOD_ATTACHMENT_STAGE,
            METHOD_ATTACHMENT_CANCEL,
            METHOD_INPUT_RETRY,
            METHOD_INPUT_ABANDON,
            METHOD_QUEUE_MOVE,
            METHOD_QUEUE_EDIT,
            METHOD_QUEUE_PROMOTE,
            METHOD_QUEUE_WITHDRAW,
            METHOD_INTERACTION_RESPOND,
            METHOD_INTERACTION_HOLD,
            METHOD_DRAFT_SAVE,
            METHOD_DRAFT_CLEAR,
            METHOD_VIEW_CHANGED,
            METHOD_VIEW_ACK,
            METHOD_SCOPE_INVALIDATED,
            METHOD_SESSION_CREATE,
            METHOD_SESSION_RENAME,
            METHOD_SESSION_SET_ARCHIVED,
            METHOD_SESSION_SET_PINNED,
            METHOD_SESSION_DELETE,
            METHOD_SESSION_BATCH,
            METHOD_SESSION_CREATE_TAB,
            METHOD_SESSION_NEW_CHILD,
            METHOD_NAVIGATION_MOVE_SESSION,
            METHOD_NAVIGATION_MOVE_SECTION,
            METHOD_SETTINGS_CHANGE,
            METHOD_SCHEDULE_SAVE,
            METHOD_SCHEDULE_RUN,
            METHOD_AUTOMATION_CONFIGURE,
            METHOD_AUTOMATION_CANCEL,
            METHOD_PROVIDER_INSTALL,
            METHOD_PROVIDER_PROBE,
            METHOD_PROVIDER_AUTHENTICATE,
            METHOD_CATALOG_CREATE,
            METHOD_CATALOG_UPDATE,
            METHOD_CATALOG_DELETE,
            METHOD_PROJECT_ADD,
            METHOD_PROJECT_REMOVE,
            METHOD_PROJECT_ARCHIVE,
            METHOD_PROJECT_ENABLE,
            METHOD_PROJECT_STOP,
            METHOD_AGENT_RENAME,
            METHOD_AGENT_DELETE,
            METHOD_AGENT_SELECT_SESSION_MODEL,
            METHOD_AUTH_START,
            METHOD_AUTH_CANCEL,
            METHOD_AUTH_RETRY,
            METHOD_AUTH_SIGN_OUT,
            METHOD_WORKSPACE_SELECT,
            METHOD_WORKSPACE_CREATE,
            METHOD_WORKSPACE_RECONNECT,
            METHOD_PAIRING_START,
            METHOD_ADMISSION_DECIDE,
            METHOD_MACHINE_RESOLVE_CONFLICTS,
            METHOD_LEDGER_AUDIT,
            METHOD_LEDGER_COMPARE,
            METHOD_SESSION_RETRY_SYNC,
            METHOD_SESSION_EDIT_AND_RESEND,
            METHOD_SESSION_FORK,
            METHOD_SESSION_GOAL,
            METHOD_PROPOSAL_DECIDE,
            METHOD_SESSION_MARK_READ,
            METHOD_SESSION_MARK_UNREAD,
            METHOD_SESSION_ACKNOWLEDGE_FAILURE,
            METHOD_SESSION_SUGGEST_TITLE,
            METHOD_SESSION_SET_TAB_CLOSED,
            METHOD_SESSION_SET_COLLABORATION_STOPPED,
            METHOD_SESSION_SET_PARENT,
            METHOD_SESSION_SET_STATUS,
            METHOD_SESSION_UNDO_STATUS,
            METHOD_SESSION_TERMINATE,
            METHOD_SESSION_UPSERT_TURN,
            METHOD_DOC_OPEN,
            METHOD_DOC_READ,
            METHOD_DOC_EDIT,
            METHOD_DOC_CLOSE,
            METHOD_PLUGIN_INVOKE,
            METHOD_MACHINE_PING,
            METHOD_MACHINE_SAMPLE,
            METHOD_MACHINE_RESTART,
            METHOD_MACHINE_UPGRADE,
            METHOD_SURFACE_UPDATE,
            METHOD_SHARE_PUBLISH,
        ];
        let control = [
            METHOD_WORKSPACE_DETACH,
            METHOD_WATCH_CLOSE,
            METHOD_CALL_CANCEL,
            METHOD_TURN_STOP,
            METHOD_ATTACHMENT_CANCEL,
            METHOD_INPUT_ABANDON,
            METHOD_AUTOMATION_CANCEL,
            METHOD_AUTH_CANCEL,
            METHOD_AUTH_SIGN_OUT,
            METHOD_SESSION_TERMINATE,
            METHOD_DOC_CLOSE,
            METHOD_VIEW_ACK,
        ];
        let s2c = [METHOD_VIEW_CHANGED, METHOD_SCOPE_INVALIDATED];
        for method in all {
            assert!(is_canonical_ui_method(method), "{method}");
            assert!(!is_app_server_ui_forbidden_method(method), "{method}");
            assert_eq!(
                is_canonical_ui_control_method(method),
                control.contains(&method),
                "{method}"
            );
            assert!(
                METHOD_CATALOG.iter().any(|d| d.method == method),
                "missing catalog entry for {method}"
            );
            let ui_res = authorize_role_method(ClientRole::UiClient, method);
            assert_eq!(ui_res.is_ok(), !s2c.contains(&method), "{method}");
            assert!(authorize_role_method(ClientRole::DesktopHost, method).is_err());
            assert!(authorize_role_method(ClientRole::AgentRunner, method).is_err());
        }
        assert!(!is_canonical_ui_method(METHOD_CLIENT_EXECUTE));
        assert!(!is_canonical_ui_method(METHOD_PUSH_REGISTER));
        assert!(!is_canonical_ui_method(METHOD_PUSH_UNREGISTER));
        assert!(!is_canonical_ui_method(METHOD_SHARE_INTAKE));
        for host_only in [
            METHOD_PUSH_REGISTER,
            METHOD_PUSH_UNREGISTER,
            METHOD_SHARE_INTAKE,
        ] {
            assert!(authorize_role_method(ClientRole::DesktopHost, host_only).is_ok());
            assert!(authorize_role_method(ClientRole::UiClient, host_only).is_err());
            assert!(authorize_role_method(ClientRole::AgentRunner, host_only).is_err());
        }
        assert!(!is_canonical_ui_control_method(METHOD_VIEW_READ));
        assert!(is_app_server_ui_forbidden_method("pairing/approve"));
        assert!(is_app_server_ui_forbidden_method("PAIRING/START"));
    }

    #[test]
    fn wire_frame_18b_codec_chunking_reassembly_and_fail_closed_validation() {
        let mut seq = 0u32;
        let mut next_seq = || {
            seq += 1;
            seq
        };

        // 1. Exact 18-byte big-endian layout check with JSON routing header + raw binary tail.
        let header = HybridFrameHeader {
            correlation_id: Some("req-99".to_string()),
            stream_key: Some("doc:today".to_string()),
            workspace_id: Some("ws-1".to_string()),
            part_index: Some(2),
            priority: Some(WirePriority::P2),
            ..HybridFrameHeader::default()
        };
        let payload = vec![0x00, 0xFF, 0xCA, 0xFE, 0xBA, 0xBE];
        let frame = WireFrame {
            kind: WireFrameKind::DocOpenSnapshot,
            flags: WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK,
            seq_id: 0x0102_0304,
            ack_id: 0x0506_0708,
            stream_id: 0x090A,
            header: Some(header.clone()),
            payload: payload.clone(),
        };
        let encoded = frame.encode().expect("encode 18B wire frame");
        assert_eq!(encoded[0], WireFrameKind::DocOpenSnapshot as u8);
        assert_eq!(encoded[1], WIRE_FLAG_FIN | WIRE_FLAG_CREDIT_ACK);
        assert_eq!(&encoded[2..6], &[0x01, 0x02, 0x03, 0x04]);
        assert_eq!(&encoded[6..10], &[0x05, 0x06, 0x07, 0x08]);
        assert_eq!(&encoded[10..12], &[0x09, 0x0A]);
        let hdr_len = u16::from_be_bytes([encoded[12], encoded[13]]) as usize;
        let pay_len =
            u32::from_be_bytes([encoded[14], encoded[15], encoded[16], encoded[17]]) as usize;
        assert_eq!(pay_len, payload.len());
        assert_eq!(encoded.len(), WIRE_FRAME_HEADER_BYTES + hdr_len + pay_len);

        // Incremental prefix decode across partial buffer slices.
        assert!(
            WireFrame::try_decode_prefix(&encoded[..17])
                .expect("partial header ok")
                .is_none()
        );
        assert!(
            WireFrame::try_decode_prefix(&encoded[..encoded.len() - 1])
                .expect("partial payload ok")
                .is_none()
        );
        let decoded = WireFrame::decode(&encoded).expect("decode full wire frame");
        assert_eq!(decoded, frame);

        // 2. Fail-closed checks: unknown kind, unknown flags, >64 KiB payload, trailing bytes, CAS mismatch.
        let mut bad_kind = encoded.clone();
        bad_kind[0] = 250;
        assert!(WireFrame::decode(&bad_kind).is_err());

        let mut bad_flags = encoded.clone();
        bad_flags[1] = 0x80;
        assert!(WireFrame::decode(&bad_flags).is_err());

        let mut oversized_payload_hdr = [0u8; WIRE_FRAME_HEADER_BYTES];
        oversized_payload_hdr[0] = WireFrameKind::RpcJson as u8;
        oversized_payload_hdr[1] = WIRE_FLAG_FIN;
        oversized_payload_hdr[14..18]
            .copy_from_slice(&((MAX_WIRE_FRAME_PAYLOAD_BYTES as u32) + 1).to_be_bytes());
        assert!(WireFrame::try_decode_prefix(&oversized_payload_hdr).is_err());

        let mut trailing = encoded.clone();
        trailing.push(0x00);
        assert!(WireFrame::decode(&trailing).is_err());

        let bad_cas = WireFrame {
            kind: WireFrameKind::DocLocalUpdate,
            flags: WIRE_FLAG_FIN | WIRE_FLAG_CAS_REF,
            seq_id: 1,
            ack_id: 0,
            stream_id: 1,
            header: Some(HybridFrameHeader {
                cas_ref: Some(CasBlobRef {
                    path: "/tmp/blob".to_string(),
                    sha256: "a".repeat(64),
                    byte_length: 1024,
                }),
                ..HybridFrameHeader::default()
            }),
            payload: vec![1, 2, 3], // invalid: inline payload must be empty when CAS_REF is set
        };
        assert!(bad_cas.encode().is_err());

        // 3. 64 KiB automatic chunking + interleaved P0 frame without HoL + reassembly.
        let big_len = MAX_WIRE_FRAME_PAYLOAD_BYTES * 2 + 1234;
        let big_payload: Vec<u8> = (0..big_len).map(|i| (i % 251) as u8).collect();
        let chunks = split_into_wire_chunks(
            WireFrameKind::DocOpenSnapshot,
            0,
            7,
            10,
            Some(header.clone()),
            &big_payload,
            &mut next_seq,
        )
        .expect("split 130 KiB payload");
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].flags, 0);
        assert_eq!(chunks[0].payload.len(), MAX_WIRE_FRAME_PAYLOAD_BYTES);
        assert_eq!(chunks[1].flags, WIRE_FLAG_CONTINUATION);
        assert_eq!(chunks[1].payload.len(), MAX_WIRE_FRAME_PAYLOAD_BYTES);
        assert_eq!(chunks[2].flags, WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN);
        assert_eq!(chunks[2].payload.len(), 1234);

        let mut reassembler = WireFrameReassembler::new();
        assert!(
            reassembler
                .push(chunks[0].clone())
                .expect("chunk 0")
                .is_none()
        );
        // Interleave a P0 Ping on stream_id=0 while stream 7 is mid-assembly!
        let ping = WireFrame::control(WireFrameKind::Ping, 11, None).expect("ping");
        let ping_msg = reassembler
            .push(ping)
            .expect("ping ok")
            .expect("P0 ping delivers immediately without waiting for P2 chunks");
        assert_eq!(ping_msg.kind, WireFrameKind::Ping);
        assert!(
            reassembler
                .push(chunks[1].clone())
                .expect("chunk 1")
                .is_none()
        );
        let done = reassembler
            .push(chunks[2].clone())
            .expect("chunk 2")
            .expect("final chunk completes reassembly");
        assert_eq!(done.kind, WireFrameKind::DocOpenSnapshot);
        assert_eq!(done.header, Some(header));
        assert_eq!(done.payload, big_payload);
        assert_eq!(reassembler.buffered_bytes(), 0);
        assert_eq!(reassembler.active_stream_count(), 0);

        // Continuation for unknown stream fails closed.
        let orphan_cont = WireFrame {
            kind: WireFrameKind::DocOpenSnapshot,
            flags: WIRE_FLAG_CONTINUATION | WIRE_FLAG_FIN,
            seq_id: 99,
            ack_id: 0,
            stream_id: 55,
            header: None,
            payload: vec![1, 2, 3],
        };
        assert!(reassembler.push(orphan_cont).is_err());
    }

    #[test]
    fn x03_x08_role_method_catalog_and_e2ee_action_allowlist_matrix() {
        let all_roles = [
            ClientRole::DesktopHost,
            ClientRole::UiClient,
            ClientRole::AgentRunner,
        ];
        // Cross-check every descriptor in METHOD_CATALOG against authorize_role_method (X-08).
        for desc in METHOD_CATALOG {
            for role in all_roles {
                let res = authorize_role_method(role, desc.method);
                let should_allow = matches!(
                    desc.direction,
                    MethodDirection::ClientToServerRequest
                        | MethodDirection::ClientToServerNotification
                ) && !is_handshake_method(desc.method)
                    && desc.allowed_roles.contains(&role);
                assert_eq!(
                    res.is_ok(),
                    should_allow,
                    "role={} method={} dir={:?} expected_allow={should_allow}",
                    role.as_str(),
                    desc.method,
                    desc.direction
                );
            }
        }

        // X-03: export_notification_keys is strictly DesktopHost-only; UiClient & AgentRunner fail closed.
        assert!(authorize_e2ee_action(ClientRole::DesktopHost, "export_notification_keys").is_ok());
        assert_eq!(
            authorize_e2ee_action(ClientRole::UiClient, "export_notification_keys")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            authorize_e2ee_action(ClientRole::AgentRunner, "export_notification_keys")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        let ui_export_cmd = ClientCommandDto::E2ee {
            action: "export_notification_keys".to_string(),
            workspace_id: WorkspaceId("ws-1".to_string()),
            payload: serde_json::json!({}),
        };
        assert_eq!(
            authorize_ui_client_command(&ui_export_cmd)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );

        // X-03: unknown / new E2EE or machine actions fail closed on UiClient (allowlist, not blacklist).
        let ui_unknown_e2ee = ClientCommandDto::E2ee {
            action: "future_secret_export".to_string(),
            workspace_id: WorkspaceId("ws-1".to_string()),
            payload: serde_json::json!({}),
        };
        assert_eq!(
            authorize_ui_client_command(&ui_unknown_e2ee)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        let ui_unknown_machine = ClientCommandDto::Machine {
            action: "future_admin_op".to_string(),
            workspace_id: None,
            machine_id: None,
            payload: serde_json::json!({}),
        };
        assert_eq!(
            authorize_ui_client_command(&ui_unknown_machine)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        let ui_safe_e2ee = ClientCommandDto::E2ee {
            action: "desktop_status".to_string(),
            workspace_id: WorkspaceId("ws-1".to_string()),
            payload: serde_json::json!({}),
        };
        assert!(authorize_ui_client_command(&ui_safe_e2ee).is_ok());

        // Desktop E2EE zero-key lifecycle actions must be permitted on UiClient & DesktopHost
        // (and remain forbidden on AgentRunner).
        let desktop_lifecycle_actions = [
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
        for action in desktop_lifecycle_actions {
            assert!(
                authorize_e2ee_action(ClientRole::UiClient, action).is_ok(),
                "UiClient must be authorized for zero-key desktop E2EE lifecycle action '{action}'"
            );
            assert!(
                authorize_e2ee_action(ClientRole::DesktopHost, action).is_ok(),
                "DesktopHost must be authorized for desktop E2EE lifecycle action '{action}'"
            );
            assert_eq!(
                authorize_e2ee_action(ClientRole::AgentRunner, action)
                    .unwrap_err()
                    .kind,
                PortErrorKind::Forbidden,
                "AgentRunner must stay forbidden from desktop E2EE action '{action}'"
            );
            let cmd = ClientCommandDto::E2ee {
                action: action.to_string(),
                workspace_id: WorkspaceId("ws-1".to_string()),
                payload: serde_json::json!({}),
            };
            assert!(
                authorize_ui_client_command(&cmd).is_ok(),
                "UiClient client/execute must authorize '{action}'"
            );
        }

        // X-01: authorize_agent_runner_machine_rpc is a strict allowlist (unknown sub-methods fail closed).
        for allowed in AGENT_RUNNER_ALLOWED_MACHINE_RPC_METHODS {
            assert!(authorize_agent_runner_machine_rpc(allowed).is_ok());
        }
        for rejected in [
            "future/unlisted-op",
            "session/send-personal-message",
            "session/history-write",
            "machine/acp-binary-status",
            "machine/restore-id",
            "workspace/attach",
        ] {
            assert_eq!(
                authorize_agent_runner_machine_rpc(rejected)
                    .unwrap_err()
                    .kind,
                PortErrorKind::Forbidden,
                "unlisted machine/rpc method '{rejected}' must be rejected"
            );
        }
    }

    #[test]
    fn e2ee_role_allowlists_and_ui_contract_json_match_exhaustive_classification() {
        use lody_ports::E2eeAction;
        use std::collections::BTreeSet;

        let mut expected_ui_sorted: Vec<&str> = E2eeAction::ALL
            .iter()
            .copied()
            .filter(|&a| is_e2ee_action_allowed_for_role(ClientRole::UiClient, a))
            .map(E2eeAction::as_str)
            .collect();
        expected_ui_sorted.sort_unstable();

        let contract_actions: Vec<String> =
            serde_json::from_str(include_str!("../contracts/ui-allowed-e2ee-actions.json"))
                .expect("parse ui-allowed-e2ee-actions.json");
        assert_eq!(contract_actions, expected_ui_sorted);

        let ui_slice_set: BTreeSet<&str> = UI_CLIENT_ALLOWED_E2EE_ACTIONS.iter().copied().collect();
        assert_eq!(ui_slice_set.len(), UI_CLIENT_ALLOWED_E2EE_ACTIONS.len());
        let expected_ui_set: BTreeSet<&str> = expected_ui_sorted.iter().copied().collect();
        assert_eq!(ui_slice_set, expected_ui_set);

        let host_slice_set: BTreeSet<&str> =
            DESKTOP_HOST_ALLOWED_E2EE_ACTIONS.iter().copied().collect();
        assert_eq!(
            host_slice_set.len(),
            DESKTOP_HOST_ALLOWED_E2EE_ACTIONS.len()
        );
        let expected_host_set: BTreeSet<&str> = E2eeAction::ALL
            .iter()
            .copied()
            .filter(|&a| is_e2ee_action_allowed_for_role(ClientRole::DesktopHost, a))
            .map(E2eeAction::as_str)
            .collect();
        assert_eq!(host_slice_set, expected_host_set);

        for &action in E2eeAction::ALL {
            assert!(!is_e2ee_action_allowed_for_role(
                ClientRole::AgentRunner,
                action
            ));
            assert_eq!(
                authorize_e2ee_action(ClientRole::UiClient, action.as_str()).is_ok(),
                is_e2ee_action_allowed_for_role(ClientRole::UiClient, action)
            );
            assert_eq!(
                authorize_e2ee_action(ClientRole::DesktopHost, action.as_str()).is_ok(),
                is_e2ee_action_allowed_for_role(ClientRole::DesktopHost, action)
            );
        }

        assert_eq!(
            authorize_e2ee_action(ClientRole::UiClient, "   ")
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
        assert_eq!(
            authorize_e2ee_action(ClientRole::DesktopHost, "unknown_future_action")
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
    }
}
