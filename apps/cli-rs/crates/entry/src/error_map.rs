#![forbid(unsafe_code)]

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use lody_app::{ErrorCode, PortError};
use serde_json::{Value, json};

pub fn http_status_for(err: &PortError) -> StatusCode {
    match err.code {
        ErrorCode::InvalidInput => StatusCode::BAD_REQUEST,
        ErrorCode::Unauthorized => StatusCode::UNAUTHORIZED,
        ErrorCode::Forbidden | ErrorCode::EntitlementReadOnly | ErrorCode::MachineIdMismatch => {
            StatusCode::FORBIDDEN
        }
        ErrorCode::NotFound => StatusCode::NOT_FOUND,
        ErrorCode::Conflict | ErrorCode::SessionArchived => StatusCode::CONFLICT,
        ErrorCode::RateLimited => StatusCode::TOO_MANY_REQUESTS,
        ErrorCode::Timeout => StatusCode::GATEWAY_TIMEOUT,
        ErrorCode::CapabilityUnavailable | ErrorCode::UpstreamUnavailable => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        ErrorCode::Internal => StatusCode::INTERNAL_SERVER_ERROR,
    }
}

pub fn log_if_server_error(err: &PortError) {
    let status = http_status_for(err);
    if status.is_server_error() {
        lody_telemetry::tracing::warn!(
            error_code = err.code.as_str(),
            status = status.as_u16(),
            kind = ?err.kind,
            message = %err.message,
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
            err.message.clone(),
            Some(err.code),
        )),
    )
        .into_response()
}

pub fn ok_false_envelope(err: &PortError) -> Response {
    log_if_server_error(err);
    (
        StatusCode::OK,
        Json(lody_wire::ControlErrResponse::new(
            err.message.clone(),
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
        "error": err.message,
    })
}

pub fn project_control_error_code(err: &PortError) -> (&'static str, String) {
    log_if_server_error(err);
    if let Some(stripped) = err.message.strip_prefix("path_invalid:") {
        return ("path_invalid", stripped.trim().to_string());
    }
    let code = match err.code {
        ErrorCode::InvalidInput => "invalid_request",
        ErrorCode::Unauthorized | ErrorCode::Forbidden | ErrorCode::EntitlementReadOnly => {
            "access_denied"
        }
        ErrorCode::NotFound => "local_project_not_found",
        ErrorCode::Conflict | ErrorCode::SessionArchived | ErrorCode::MachineIdMismatch => {
            "already_exists"
        }
        ErrorCode::UpstreamUnavailable
        | ErrorCode::CapabilityUnavailable
        | ErrorCode::Timeout
        | ErrorCode::RateLimited => "daemon_unavailable",
        ErrorCode::Internal => "execution_failed",
    };
    (code, err.message.clone())
}

pub fn mcp_tool_error_code(err: &PortError) -> &'static str {
    log_if_server_error(err);
    match err.code {
        ErrorCode::InvalidInput => "INVALID_INPUT",
        ErrorCode::Unauthorized => "UNAUTHORIZED",
        ErrorCode::Forbidden => "FORBIDDEN",
        ErrorCode::MachineIdMismatch => "MACHINE_ID_MISMATCH",
        ErrorCode::NotFound => "NOT_FOUND",
        ErrorCode::Conflict => "CONFLICT",
        ErrorCode::SessionArchived => "SESSION_ARCHIVED",
        ErrorCode::CapabilityUnavailable => "CAPABILITY_UNAVAILABLE",
        ErrorCode::EntitlementReadOnly => "ENTITLEMENT_READ_ONLY",
        ErrorCode::Timeout => "TIMEOUT",
        ErrorCode::UpstreamUnavailable => "UNAVAILABLE",
        ErrorCode::RateLimited => "RATE_LIMITED",
        ErrorCode::Internal => "INTERNAL",
    }
}

pub fn mcp_jsonrpc_error(id: Value, err: &PortError) -> Value {
    log_if_server_error(err);
    let rpc_code = match err.code {
        ErrorCode::InvalidInput => -32602,
        ErrorCode::NotFound => -32601,
        ErrorCode::Unauthorized | ErrorCode::Forbidden | ErrorCode::EntitlementReadOnly => -32001,
        ErrorCode::Conflict | ErrorCode::SessionArchived | ErrorCode::MachineIdMismatch => -32009,
        ErrorCode::RateLimited => -32029,
        ErrorCode::Timeout | ErrorCode::CapabilityUnavailable | ErrorCode::UpstreamUnavailable => {
            -32003
        }
        ErrorCode::Internal => -32603,
    };
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": rpc_code,
            "message": err.message,
            "data": {
                "code": err.code,
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::PortErrorKind;

    #[test]
    fn http_status_for_maps_all_error_codes_exhaustively() {
        let cases = [
            (ErrorCode::InvalidInput, StatusCode::BAD_REQUEST),
            (ErrorCode::Unauthorized, StatusCode::UNAUTHORIZED),
            (ErrorCode::Forbidden, StatusCode::FORBIDDEN),
            (ErrorCode::MachineIdMismatch, StatusCode::FORBIDDEN),
            (ErrorCode::NotFound, StatusCode::NOT_FOUND),
            (ErrorCode::Conflict, StatusCode::CONFLICT),
            (ErrorCode::SessionArchived, StatusCode::CONFLICT),
            (
                ErrorCode::CapabilityUnavailable,
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            (ErrorCode::EntitlementReadOnly, StatusCode::FORBIDDEN),
            (ErrorCode::Timeout, StatusCode::GATEWAY_TIMEOUT),
            (
                ErrorCode::UpstreamUnavailable,
                StatusCode::SERVICE_UNAVAILABLE,
            ),
            (ErrorCode::RateLimited, StatusCode::TOO_MANY_REQUESTS),
            (ErrorCode::Internal, StatusCode::INTERNAL_SERVER_ERROR),
        ];

        for (code, expected_status) in cases {
            let err = PortError::with_code(code, format!("msg for {}", code.as_str()));
            assert_eq!(http_status_for(&err), expected_status);
        }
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
