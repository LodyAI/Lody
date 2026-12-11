#![forbid(unsafe_code)]

//! Single source of truth for the bidirectional Lody app-server JSON-RPC 2.0
//! wire protocol, 3-step handshake state machine, binary frame header codec,
//! three-role isolation policy, and deterministic TypeScript / JSON Schema export.
//!
//! This crate intentionally performs zero I/O and imports no async runtime.

pub mod binary;
pub mod codegen;
pub mod handshake;
pub mod jsonrpc;
pub mod methods;

pub use binary::{
    BINARY_FLAG_END_OF_STREAM, BINARY_FRAME_HEADER_PREFIX_BYTES, BINARY_FRAME_MAGIC, BinaryFrame,
    BinaryFrameKind, MAX_BINARY_CORRELATION_ID_BYTES, MAX_BINARY_FRAME_PAYLOAD_BYTES,
    MAX_BINARY_STREAM_KEY_BYTES, MAX_BINARY_WORKSPACE_ID_BYTES,
};
pub use codegen::{
    generate_json_schema_bundle, generate_json_schema_document, generate_typescript_bundle,
    generate_typescript_single_file,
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
    CatalogEventDto, ClientCommandDto, ClientEventDto, ClientEventKindDto, ClientExecuteParams,
    ClientExecuteResult, ClientReplyDto, ClientStatusDto, ClientSubscribeEventsParams,
    ClientSubscribeEventsResult, ClientUnsubscribeEventsParams, ClientUnsubscribeEventsResult,
    DaemonStartParams, DaemonStatusParams, DaemonStatusResult, DaemonStopParams, DaemonStopResult,
    DocBridgeApplyLocalUpdateParams, DocBridgeApplyLocalUpdateResult, DocBridgeCloseParams,
    DocBridgeCloseResult, DocBridgeOpenParams, DocBridgeOpenResult, DocBridgeSubscribeParams,
    DocBridgeSubscribeResult, E2EE_LOCAL_ONLY_METHODS, E2eeStateDto, FileResolveLocalParams,
    FileResolveLocalResult, HostAuthTokenParams, HostAuthTokenResult, HostKekUnwrapParams,
    HostKekUnwrapResult, HostKekWrapParams, HostKekWrapResult, HostPasskeyAssertParams,
    HostPasskeyAssertResult, HostPreemptedNotification, METHOD_CATALOG, METHOD_CLIENT_EVENT,
    METHOD_CLIENT_EXECUTE, METHOD_CLIENT_SUBSCRIBE_EVENTS, METHOD_CLIENT_UNSUBSCRIBE_EVENTS,
    METHOD_DAEMON_START, METHOD_DAEMON_STATUS, METHOD_DAEMON_STOP,
    METHOD_DOC_BRIDGE_APPLY_LOCAL_UPDATE, METHOD_DOC_BRIDGE_CLOSE, METHOD_DOC_BRIDGE_OPEN,
    METHOD_DOC_BRIDGE_SUBSCRIBE_UPDATES, METHOD_FILE_RESOLVE_LOCAL, METHOD_HOST_AUTH_TOKEN,
    METHOD_HOST_KEK_UNWRAP, METHOD_HOST_KEK_WRAP, METHOD_HOST_PASSKEY_ASSERT,
    METHOD_HOST_PREEMPTED, METHOD_MACHINE_RPC, METHOD_MCP_CALL_TOOL, METHOD_MCP_INITIALIZE,
    METHOD_MCP_LIST_TOOLS, METHOD_MCP_TOOLS_CALL_ALIAS, METHOD_MCP_TOOLS_LIST_ALIAS,
    METHOD_PREVIEW_ENDPOINT_REPORT, METHOD_PREVIEW_ENDPOINT_REPORT_ALIAS,
    METHOD_PREVIEW_ENDPOINT_REVOKE, METHOD_PREVIEW_ENDPOINT_REVOKE_ALIAS,
    METHOD_PREVIEW_ENDPOINT_STATUS, METHOD_PREVIEW_ENDPOINT_STATUS_ALIAS, METHOD_PROFILE_SWITCH,
    METHOD_RUNNER_MINT_TOKEN, METHOD_SESSION_CALL_TOOL, METHOD_UI_MINT_TOKEN, MachineRpcParams,
    MachineRpcResult, McpCallToolParams, McpCallToolResult, McpListToolsParams, McpListToolsResult,
    McpToolDescriptor, MethodDescriptor, MethodDirection, PreviewEndpointInfo,
    PreviewEndpointReportParams, PreviewEndpointReportResult, PreviewEndpointRevokeParams,
    PreviewEndpointRevokeResult, PreviewEndpointStatusParams, PreviewEndpointStatusResult,
    ProfileSwitchParams, ProfileSwitchResult, RunnerMintTokenParams, RunnerMintTokenResult,
    SessionCallToolParams, SessionCallToolResult, SessionEventDto, UiMintTokenParams,
    UiMintTokenResult, authorize_agent_runner_machine_rpc, authorize_binary_frame,
    authorize_role_method, authorize_ui_client_command, is_e2ee_local_only_method,
    is_handshake_method, normalize_method_name,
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
    fn binary_frame_roundtrips_raw_bytes_and_rejects_corruption() {
        let payload = vec![0x00, 0xFF, 0x13, 0x37, 0xDE, 0xAD, 0xBE, 0xEF];
        let frame = BinaryFrame::new(
            BinaryFrameKind::DocOpenSnapshot,
            "req-42",
            "doc:session-1",
            payload.clone(),
        )
        .with_workspace_id("ws-1")
        .with_part(3, true);

        let encoded = frame.encode().expect("encode binary frame");
        assert_eq!(&encoded[0..4], &BINARY_FRAME_MAGIC);
        let decoded = BinaryFrame::decode(&encoded).expect("decode binary frame");
        assert_eq!(decoded, frame);
        assert_eq!(decoded.payload, payload);

        // Truncated frame is rejected.
        assert!(BinaryFrame::decode(&encoded[..encoded.len() - 1]).is_err());
        // Bad magic is rejected.
        let mut bad_magic = encoded.clone();
        bad_magic[0] = b'X';
        assert!(BinaryFrame::decode(&bad_magic).is_err());
        // Trailing bytes are rejected.
        let mut trailing = encoded;
        trailing.push(0xAA);
        assert!(BinaryFrame::decode(&trailing).is_err());
    }

    #[test]
    fn role_isolation_matrix_rejects_cross_role_and_e2ee_local_only_calls() {
        // DesktopHost allowed vs forbidden
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_PROFILE_SWITCH).is_ok());
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_UI_MINT_TOKEN).is_ok());
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_CLIENT_EXECUTE).is_err());
        assert!(authorize_role_method(ClientRole::DesktopHost, METHOD_MCP_CALL_TOOL).is_err());

        // UiClient allowed vs forbidden
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_CLIENT_EXECUTE).is_ok());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_DOC_BRIDGE_OPEN).is_ok());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_PROFILE_SWITCH).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_DAEMON_STOP).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_MCP_LIST_TOOLS).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_SESSION_CALL_TOOL).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, METHOD_HOST_KEK_UNWRAP).is_err());
        assert!(authorize_role_method(ClientRole::UiClient, "e2ee/read-kek").is_err());

        // UiClient zero-key guard inside client/execute
        let safe_cmd = ClientCommandDto::Session {
            action: "list".to_string(),
            workspace_id: WorkspaceId("ws-1".to_string()),
            session_id: None,
            turn_id: None,
            payload: serde_json::json!({}),
        };
        assert!(authorize_ui_client_command(&safe_cmd).is_ok());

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

        // AgentRunner allowed vs forbidden
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_MACHINE_RPC).is_ok());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_MCP_CALL_TOOL).is_ok());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_SESSION_CALL_TOOL).is_ok());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_FILE_RESOLVE_LOCAL).is_ok());
        assert!(
            authorize_role_method(ClientRole::AgentRunner, METHOD_PREVIEW_ENDPOINT_REPORT).is_ok()
        );
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_CLIENT_EXECUTE).is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_DOC_BRIDGE_OPEN).is_err());
        assert!(authorize_role_method(ClientRole::AgentRunner, METHOD_UI_MINT_TOKEN).is_err());
        assert!(authorize_agent_runner_machine_rpc("session/live-status").is_ok());
        assert!(authorize_agent_runner_machine_rpc("e2ee/pair").is_err());
        assert!(authorize_agent_runner_machine_rpc("permission/approve").is_err());
        assert!(authorize_agent_runner_machine_rpc("host/kek-unwrap").is_err());

        // Binary frame authorization
        assert!(
            authorize_binary_frame(ClientRole::UiClient, BinaryFrameKind::DocLocalUpdate).is_ok()
        );
        assert!(
            authorize_binary_frame(ClientRole::AgentRunner, BinaryFrameKind::DocLocalUpdate)
                .is_err()
        );
    }

    #[test]
    fn codegen_typescript_and_json_schema_are_deterministic_and_complete() {
        let ts_a = generate_typescript_bundle();
        let ts_b = generate_typescript_bundle();
        assert_eq!(ts_a, ts_b, "TypeScript generation must be deterministic");
        assert!(ts_a.contains_key("index.ts"));
        assert!(ts_a.contains_key("methods.ts"));
        let methods_ts = ts_a.get("methods.ts").expect("methods.ts");
        for desc in METHOD_CATALOG {
            assert!(
                methods_ts.contains(desc.method),
                "methods.ts missing method {}",
                desc.method
            );
        }

        let single = generate_typescript_single_file();
        assert!(single.contains("ClientRole"));
        assert!(single.contains("  jsonrpc: typeof JSONRPC_VERSION;"));
        assert!(single.contains("HostKekWrapParams"));
        assert!(single.contains("DocBridgeOpenParams"));
        assert!(single.contains("PreviewEndpointReportParams"));

        let js_a = generate_json_schema_bundle();
        let js_b = generate_json_schema_bundle();
        assert_eq!(js_a, js_b, "JSON Schema generation must be deterministic");
        let root_doc = generate_json_schema_document();
        assert_eq!(
            root_doc.get("$schema").and_then(serde_json::Value::as_str),
            Some("https://json-schema.org/draft/2020-12/schema")
        );
        let defs = root_doc
            .get("$defs")
            .and_then(serde_json::Value::as_object)
            .expect("$defs object");
        for required_def in [
            "InitializeParams",
            "InitializeResult",
            "HostKekWrapParams",
            "ClientExecuteParams",
            "DocBridgeOpenParams",
            "MachineRpcParams",
            "PreviewEndpointReportParams",
            "BinaryFrameHeader",
        ] {
            assert!(
                defs.contains_key(required_def),
                "missing def {required_def}"
            );
        }

        // Verify live Rust DTOs match generated JSON Schema required properties and keys.
        let init_params_val = serde_json::to_value(InitializeParams {
            protocol_version: APP_PROTOCOL_VERSION,
            role: ClientRole::UiClient,
            token: "ui_tok".to_string(),
            client_instance_id: "renderer-1".to_string(),
            invocation_token: None,
            capabilities: vec!["binary-frames".to_string()],
            client_name: None,
            client_version: None,
        })
        .expect("serialize InitializeParams");
        let init_schema = defs
            .get("InitializeParams")
            .expect("InitializeParams schema");
        let req_fields = init_schema["required"].as_array().expect("required array");
        let obj = init_params_val.as_object().expect("json object");
        for req_field in req_fields {
            let key = req_field.as_str().expect("field name");
            assert!(
                obj.contains_key(key),
                "serialized InitializeParams missing schema required key '{key}'"
            );
        }
        let schema_props = init_schema["properties"].as_object().expect("properties");
        for key in obj.keys() {
            assert!(
                schema_props.contains_key(key),
                "serialized InitializeParams key '{key}' missing from schema properties"
            );
        }
    }
}
