#![forbid(unsafe_code)]

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use lody_app::{ErrorCode, PortError};
use serde_json::{Value, json};

pub fn http_status_for(err: &PortError) -> StatusCode {
    StatusCode::from_u16(err.code().http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

pub fn log_if_server_error(err: &PortError) {
    let status = http_status_for(err);
    if status.is_server_error() {
        lody_telemetry::tracing::warn!(
            error_code = err.code().app_rpc_code(),
            error_name = err.code().as_str(),
            status = status.as_u16(),
            kind = ?err.kind(),
            message = %err.message(),
            "entry ipc server or upstream error"
        );
    }
}

pub fn http_json_error(err: &PortError) -> Response {
    log_if_server_error(err);
    let status = http_status_for(err);
    (
        status,
        Json(lody_wire::ControlErrResponse::new(
            err.message().to_string(),
            Some(err.code()),
        )),
    )
        .into_response()
}

pub fn ok_false_envelope(err: &PortError) -> Response {
    log_if_server_error(err);
    (
        StatusCode::OK,
        Json(lody_wire::ControlErrResponse::new(
            err.message().to_string(),
            None,
        )),
    )
        .into_response()
}

pub fn session_control_err_envelope(
    response_type: &str,
    session_id: &str,
    err: &PortError,
) -> Value {
    log_if_server_error(err);
    json!({
        "type": response_type,
        "sessionId": session_id,
        "success": false,
        "error": err.message(),
    })
}

pub fn project_control_error_code(err: &PortError) -> (&'static str, String) {
    log_if_server_error(err);
    let code = match err.code() {
        ErrorCode::PathInvalid => "path_invalid",
        ErrorCode::InvalidInput | ErrorCode::SessionParentCycle | ErrorCode::SessionAmbiguous => {
            "invalid_request"
        }
        ErrorCode::Unauthorized
        | ErrorCode::AuthExpired
        | ErrorCode::Forbidden
        | ErrorCode::E2eeDeviceRevoked
        | ErrorCode::E2eeMemberRemoved
        | ErrorCode::E2eeWorkspaceLocked
        | ErrorCode::E2eeNotEncrypted
        | ErrorCode::PeerDenied
        | ErrorCode::EntitlementReadOnly => "access_denied",
        ErrorCode::NotFound
        | ErrorCode::SessionNotFound
        | ErrorCode::TerminalNotFound
        | ErrorCode::SessionDeleted
        | ErrorCode::E2eeMissingBinding
        | ErrorCode::E2eeNotPinned
        | ErrorCode::E2eeCustodyNotInitialized
        | ErrorCode::E2eeCustodyEmpty => "local_project_not_found",
        ErrorCode::Conflict
        | ErrorCode::SessionArchived
        | ErrorCode::MachineIdMismatch
        | ErrorCode::TerminalLimitExceeded
        | ErrorCode::E2eeUpgradeRequired
        | ErrorCode::E2eeMachineBindingConflict
        | ErrorCode::E2eeMachineIdentityLost
        | ErrorCode::RoostIdentityConflict
        | ErrorCode::RoostPatchConflict => "already_exists",
        ErrorCode::UpstreamUnavailable
        | ErrorCode::RpcUnavailable
        | ErrorCode::MachineUnavailable
        | ErrorCode::MachineOffline
        | ErrorCode::RoostCatchingUp
        | ErrorCode::HistoryBudgetExceeded
        | ErrorCode::SessionActorClosed
        | ErrorCode::E2eeNotOpen
        | ErrorCode::E2eeRpcClosed
        | ErrorCode::E2eeLocalAgentPending
        | ErrorCode::E2eePeerMissing
        | ErrorCode::CapabilityUnavailable
        | ErrorCode::WorkdirUnavailable
        | ErrorCode::MachineSigningUnavailable
        | ErrorCode::Timeout
        | ErrorCode::RpcPreSendTimeout
        | ErrorCode::RateLimited => "daemon_unavailable",
        ErrorCode::Internal => "execution_failed",
    };
    (code, err.message().to_string())
}

pub fn mcp_tool_error_code(err: &PortError) -> &'static str {
    log_if_server_error(err);
    err.code().mcp_tool_code()
}

pub fn mcp_jsonrpc_error(id: Value, err: &PortError) -> Value {
    log_if_server_error(err);
    let rpc_code = match err.code() {
        ErrorCode::InvalidInput
        | ErrorCode::PathInvalid
        | ErrorCode::SessionParentCycle
        | ErrorCode::SessionAmbiguous => -32602,
        ErrorCode::NotFound
        | ErrorCode::SessionNotFound
        | ErrorCode::TerminalNotFound
        | ErrorCode::SessionDeleted
        | ErrorCode::E2eeMissingBinding
        | ErrorCode::E2eeNotPinned
        | ErrorCode::E2eeCustodyNotInitialized
        | ErrorCode::E2eeCustodyEmpty => -32601,
        ErrorCode::Unauthorized
        | ErrorCode::AuthExpired
        | ErrorCode::Forbidden
        | ErrorCode::E2eeDeviceRevoked
        | ErrorCode::E2eeMemberRemoved
        | ErrorCode::E2eeWorkspaceLocked
        | ErrorCode::E2eeNotEncrypted
        | ErrorCode::PeerDenied
        | ErrorCode::EntitlementReadOnly => -32001,
        ErrorCode::Conflict
        | ErrorCode::SessionArchived
        | ErrorCode::MachineIdMismatch
        | ErrorCode::TerminalLimitExceeded
        | ErrorCode::E2eeUpgradeRequired
        | ErrorCode::E2eeMachineBindingConflict
        | ErrorCode::E2eeMachineIdentityLost
        | ErrorCode::RoostIdentityConflict
        | ErrorCode::RoostPatchConflict => -32009,
        ErrorCode::RateLimited => -32029,
        ErrorCode::Timeout
        | ErrorCode::RpcPreSendTimeout
        | ErrorCode::CapabilityUnavailable
        | ErrorCode::WorkdirUnavailable
        | ErrorCode::MachineSigningUnavailable
        | ErrorCode::UpstreamUnavailable
        | ErrorCode::RpcUnavailable
        | ErrorCode::MachineUnavailable
        | ErrorCode::MachineOffline
        | ErrorCode::RoostCatchingUp
        | ErrorCode::HistoryBudgetExceeded
        | ErrorCode::SessionActorClosed
        | ErrorCode::E2eeNotOpen
        | ErrorCode::E2eeRpcClosed
        | ErrorCode::E2eeLocalAgentPending
        | ErrorCode::E2eePeerMissing => -32003,
        ErrorCode::Internal => -32603,
    };
    let mut data = serde_json::Map::new();
    data.insert("code".to_string(), json!(err.code()));
    if let Some(retry_after_ms) = err.retry_after_ms() {
        data.insert("retryAfterMs".to_string(), json!(retry_after_ms));
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": rpc_code,
            "message": err.message(),
            "data": Value::Object(data),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::PortErrorKind;

    #[test]
    fn http_status_for_maps_all_error_codes_exhaustively() {
        for &code in ErrorCode::ALL {
            let err = PortError::with_code(code, format!("msg for {}", code.as_str()));
            assert_eq!(http_status_for(&err).as_u16(), code.http_status());
            assert_eq!(mcp_tool_error_code(&err), code.mcp_tool_code());
            let _ = project_control_error_code(&err);
            let _ = mcp_jsonrpc_error(json!(1), &err);
        }

        let path_err = PortError::path_invalid("must be absolute");
        assert_eq!(
            project_control_error_code(&path_err),
            ("path_invalid", "must be absolute".to_string())
        );
    }

    #[test]
    fn http_json_error_and_mcp_jsonrpc_error_encode_canonical_envelopes() {
        let err = PortError::new(PortErrorKind::InvalidInput, "bad param");
        let resp = http_json_error(&err);
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

        let rpc = mcp_jsonrpc_error(json!(7), &err);
        assert_eq!(rpc["jsonrpc"], "2.0");
        assert_eq!(rpc["id"], 7);
        assert_eq!(rpc["error"]["code"], -32602);
        assert_eq!(rpc["error"]["message"], "bad param");
        assert_eq!(rpc["error"]["data"]["code"], "invalid_input");

        let env = session_control_err_envelope("session/image-resolve-local_response", "s1", &err);
        assert_eq!(env["type"], "session/image-resolve-local_response");
        assert_eq!(env["sessionId"], "s1");
        assert_eq!(env["success"], false);
        assert_eq!(env["error"], "bad param");
        assert!(env.get("code").is_none());
    }
}
