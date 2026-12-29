use crate::ipc::{LOCAL_CONTROL_HEADER, ServerState, check_token};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, FromRequest, Request, State};
use axum::http::{HeaderMap, Method, StatusCode, header};
use axum::routing::post;
use axum::{Json, Router};
use lody_app::{ErrorCode, PortError};
use serde_json::{Value, json};
use std::sync::Arc;

// Match MAX_REQUEST_BODY_BYTES on the TypeScript control socket.
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
const PAIRING_UNAVAILABLE: &str = "e2ee_pairing_unavailable";
const RESET_UNAVAILABLE: &str = "e2ee_reset_unavailable";
const INVALID_INPUT: &str = "e2ee_invalid_input";
const INVALID_RESPONSE: &str = "e2ee_invalid_response";

type Reply = (StatusCode, Json<Value>);

#[derive(Clone, Copy)]
enum Operation {
    Pair,
    Reset,
}

pub(crate) fn routes() -> Router<Arc<ServerState>> {
    Router::new()
        .route(
            "/e2ee/pairing",
            post(handle_local_e2ee_pairing).fallback(method_failure),
        )
        .route(
            "/e2ee/reset-identity",
            post(handle_local_e2ee_reset_identity).fallback(method_failure),
        )
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

pub(crate) async fn handle_local_e2ee_pairing(
    State(state): State<Arc<ServerState>>,
    request: Request,
) -> Reply {
    handle(state, request, Operation::Pair).await
}

pub(crate) async fn handle_local_e2ee_reset_identity(
    State(state): State<Arc<ServerState>>,
    request: Request,
) -> Reply {
    handle(state, request, Operation::Reset).await
}

fn authenticate(headers: &HeaderMap, token: &str) -> Result<(), Reply> {
    check_token(headers, token)?;
    if headers
        .get(LOCAL_CONTROL_HEADER)
        .is_none_or(|value| value != "1")
    {
        return Err(failure(StatusCode::FORBIDDEN, "forbidden"));
    }
    Ok(())
}

async fn method_failure(
    State(state): State<Arc<ServerState>>,
    method: Method,
    headers: HeaderMap,
) -> Reply {
    // The TypeScript socket checks the token before the method or control marker.
    if let Err(reply) = check_token(&headers, &state.token) {
        return reply;
    }
    if method == Method::OPTIONS {
        return failure(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed");
    }
    failure(StatusCode::NOT_FOUND, "not_found")
}

async fn handle(state: Arc<ServerState>, request: Request, operation: Operation) -> Reply {
    if let Err(reply) = authenticate(request.headers(), &state.token) {
        return reply;
    }
    if request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|length| length > MAX_BODY_BYTES)
    {
        return failure(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large");
    }

    let bytes = match Bytes::from_request(request, &()).await {
        Ok(bytes) => bytes,
        Err(error) => {
            let status = error.status();
            if status == StatusCode::PAYLOAD_TOO_LARGE {
                return failure(status, "payload_too_large");
            }
            return failure(StatusCode::INTERNAL_SERVER_ERROR, "request_stream_error");
        }
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return failure(StatusCode::BAD_REQUEST, INVALID_INPUT);
    };
    if !operation.valid_request(&body) {
        return failure(StatusCode::BAD_REQUEST, INVALID_INPUT);
    }
    if body["machineId"].as_str() != Some(&state.machine_id) {
        return failure(StatusCode::FORBIDDEN, "e2ee_machine_mismatch");
    }
    let prepare = body["type"] == "prepare";
    let service = Arc::clone(&state.service);
    let result = state
        .task_tracker
        .spawn_blocking(move || match operation {
            Operation::Pair => service.local_e2ee_pairing(body),
            Operation::Reset => service.local_e2ee_reset_identity(body),
        })
        .await;
    match result {
        Ok(Ok(response)) if operation.valid_response(&response, prepare) => {
            (StatusCode::OK, Json(response))
        }
        Ok(Ok(_)) if matches!(operation, Operation::Pair) => {
            failure(StatusCode::INTERNAL_SERVER_ERROR, INVALID_RESPONSE)
        }
        Ok(Err(error)) if error.code() == ErrorCode::CapabilityUnavailable => {
            failure(StatusCode::NOT_IMPLEMENTED, operation.unavailable())
        }
        Ok(Err(error)) if matches!(operation, Operation::Pair) => {
            let code = pairing_error_code(&error);
            if code == PAIRING_UNAVAILABLE {
                lody_telemetry::tracing::warn!(
                    error_kind = ?error.kind,
                    error_code = ?error.code(),
                    "local e2ee pairing failed and mapped to {PAIRING_UNAVAILABLE}"
                );
            }
            failure(StatusCode::SERVICE_UNAVAILABLE, code)
        }
        _ => failure(StatusCode::SERVICE_UNAVAILABLE, operation.unavailable()),
    }
}

fn failure(status: StatusCode, code: &str) -> Reply {
    (status, Json(json!({ "ok": false, "error": code })))
}

fn pairing_error_code(error: &PortError) -> &'static str {
    // Match the fixed LocalE2eePairingFailureSchema codes exactly. Any diagnostic
    // or source attached by an adapter stays inside the application.
    match error.message() {
        "e2ee_permissions" => "e2ee_permissions",
        "e2ee_identity-lost" => "e2ee_identity-lost",
        "e2ee_corrupt" => "e2ee_corrupt",
        "e2ee_conflict" => "e2ee_conflict",
        "e2ee_unavailable" => "e2ee_unavailable",
        "e2ee_identity-busy" => "e2ee_identity-busy",
        "e2ee_binding_conflict" => "e2ee_binding_conflict",
        "e2ee_identity_busy" => "e2ee_identity_busy",
        "e2ee_account_unavailable" | "e2ee_not_authenticated" => "e2ee_account_unavailable",
        "e2ee_device_revoked" => "e2ee_device_revoked",
        "e2ee_machine_mismatch" => "e2ee_machine_mismatch",
        INVALID_INPUT => INVALID_INPUT,
        INVALID_RESPONSE => INVALID_RESPONSE,
        _ => PAIRING_UNAVAILABLE,
    }
}

impl Operation {
    fn unavailable(self) -> &'static str {
        match self {
            Self::Pair => PAIRING_UNAVAILABLE,
            Self::Reset => RESET_UNAVAILABLE,
        }
    }

    // Mirror the strict v2 handoff and reset shapes in @lody/shared/e2ee-local-pairing.
    fn valid_request(self, body: &Value) -> bool {
        let Some(fields) = body.as_object() else {
            return false;
        };
        match self {
            Self::Reset => {
                fields.len() == 4
                    && bounded_utf16(&body["machineId"], 128)
                    && bounded_utf16(&body["accountId"], 128)
                    && identifier(&body["workspaceId"])
                    && uuid(&body["resetId"])
            }
            Self::Pair => {
                fields.len() == 12
                    && match body["type"].as_str() {
                        Some("prepare") => hex_string(&body["membershipId"], 32, 32),
                        Some("activate") => hex_string(&body["machineDeviceId"], 64, 64),
                        _ => false,
                    }
                    && body["version"].as_f64() == Some(2.0)
                    && machine_id(&body["machineId"])
                    && identifier(&body["accountId"])
                    && identifier(&body["workspaceId"])
                    && hex_string(&body["pairingSessionId"], 32, 32)
                    && hex_string(&body["genesisHash"], 64, 64)
                    && hex_string(&body["approverDeviceId"], 64, 64)
                    && hex_string(&body["approverSigningPublicKey"], 194, 194)
                    && hex_string(&body["checkpointHash"], 64, 64)
                    && body["checkpointPosition"].as_f64().is_some_and(|position| {
                        (0.0..=9_007_199_254_740_991.0).contains(&position)
                            && position % 129.0 == 0.0
                            && (position != 0.0 || body["checkpointHash"] == body["genesisHash"])
                    })
            }
        }
    }

    fn valid_response(self, body: &Value, prepare: bool) -> bool {
        let Some(fields) = body.as_object() else {
            return false;
        };
        if body["ok"] != true {
            return false;
        }
        match self {
            Self::Reset => {
                fields.len() == 3
                    && uuid(&body["resetId"])
                    && fields
                        .get("archive")
                        .is_some_and(|archive| archive.is_null() || archive.is_string())
            }
            Self::Pair if !prepare => fields.len() == 2 && body["type"] == "activate",
            Self::Pair => {
                machine_id(&body["machineId"])
                    && hex_string(&body["pairingSessionId"], 32, 32)
                    && match body["type"].as_str() {
                        Some("prepare-superseded") => fields.len() == 4,
                        Some("prepare") => {
                            fields.len() == 10
                                && body["version"].as_f64() == Some(2.0)
                                && hex_string(&body["deviceId"], 64, 64)
                                && hex_string(&body["possessionEvidenceHex"], 2, 32_768)
                                && hex_string(&body["credentialHash"], 64, 64)
                                && hex_string(&body["bindingSignature"], 192, 192)
                                && matches!(
                                    body["protection"].as_str(),
                                    Some("os-keystore" | "file")
                                )
                        }
                        _ => false,
                    }
            }
        }
    }
}

fn bounded_utf16(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| (1..=max).contains(&s.encode_utf16().count()))
}

fn machine_id(value: &Value) -> bool {
    value.as_str().is_some_and(|s| (1..=256).contains(&s.len()))
}

fn identifier(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        (1..=128).contains(&s.len())
            && s.bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    })
}

fn hex_string(value: &Value, min: usize, max: usize) -> bool {
    value.as_str().is_some_and(|s| {
        (min..=max).contains(&s.len())
            && s.len().is_multiple_of(2)
            && s.bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn uuid(value: &Value) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    let bytes = s.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
        && ((matches!(bytes[14], b'1'..=b'8')
            && matches!(bytes[19], b'8' | b'9' | b'a' | b'A' | b'b' | b'B'))
            || matches!(s, "00000000-0000-0000-0000-000000000000")
            || s.eq_ignore_ascii_case("ffffffff-ffff-ffff-ffff-ffffffffffff"))
}
