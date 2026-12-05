use crate::acp_ipc::format_acp_binary_status_response;
use crate::error_map;
use crate::history_ipc::{execute_history_read_value, execute_history_write_value};
use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use lody_app::{AppCommand, ErrorCode, PortError, PortErrorKind, SessionId, VerifiedPrincipal, WorkspaceId};
use serde_json::{Value, json};
use std::sync::Arc;

fn rpc_ok(result: Value) -> axum::response::Response {
    (
        StatusCode::OK,
        Json(json!({
            "ok": true,
            "result": result,
        })),
    )
        .into_response()
}

fn rpc_port_err(err: &PortError) -> axum::response::Response {
    error_map::http_json_error(err)
}

pub(crate) async fn handle_machine_rpc(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let req_machine = payload
        .get("machineId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !req_machine.is_empty() && req_machine != st.machine_id {
        return rpc_port_err(&PortError::with_code(
            ErrorCode::MachineIdMismatch,
            "machine_id_mismatch",
        ));
    }
    let method = payload
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if method.is_empty() {
        return rpc_port_err(&PortError::new(PortErrorKind::InvalidInput, "missing method"));
    }
    let ws_str = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local");
    let workspace_id = WorkspaceId(ws_str.to_string());
    let params = payload.get("params").cloned().unwrap_or_else(|| json!({}));
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };

    match method {
        "session/live-status" => {
            let sid_str = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if sid_str.is_empty() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.sessionId",
                ));
            }
            let include_activity = params
                .get("includeActivity")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let service = Arc::clone(&st.service);
            let session_id = SessionId(sid_str.clone());
            let ws_owned = workspace_id.clone();
            let res = tokio::task::spawn_blocking(move || {
                service.session_live_status(&caller, &ws_owned, &session_id, include_activity)
            })
            .await;
            match res {
                Ok(Ok(live)) => {
                    let mut result = serde_json::Map::new();
                    result.insert("type".to_string(), json!("session/live-status_response"));
                    result.insert("machineId".to_string(), json!(st.machine_id));
                    result.insert("sessionId".to_string(), json!(sid_str));
                    result.insert("success".to_string(), json!(true));
                    result.insert("state".to_string(), json!(live.state));
                    result.insert("observedAtMs".to_string(), json!(live.observed_at_ms));
                    if let Some(reason) = live.reason {
                        result.insert("reason".to_string(), json!(reason));
                    }
                    if let Some(activity) = live.activity
                        && let Ok(act_val) = serde_json::to_value(activity)
                    {
                        result.insert("activity".to_string(), act_val);
                    }
                    rpc_ok(Value::Object(result))
                }
                Ok(Err(err)) => rpc_ok(json!({
                    "type": "session/live-status_response",
                    "machineId": st.machine_id,
                    "sessionId": sid_str,
                    "success": false,
                    "state": "unknown",
                    "error": err.to_string(),
                })),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "session/cancel" => {
            let sid_str = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if sid_str.is_empty() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.sessionId",
                ));
            }
            let service = Arc::clone(&st.service);
            let cmd = AppCommand::CancelSession {
                workspace_id,
                session_id: SessionId(sid_str.clone()),
                pause_inbox: false,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(_)) => rpc_ok(json!({
                    "type": "session/cancel_response",
                    "sessionId": sid_str,
                    "success": true,
                })),
                Ok(Err(err)) => rpc_ok(json!({
                    "type": "session/cancel_response",
                    "sessionId": sid_str,
                    "success": false,
                    "error": err.to_string(),
                })),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "machine/ping" => {
            let request_id = params
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("ping")
                .to_string();
            rpc_ok(json!({
                "type": "machine/ping_response",
                "machineId": st.machine_id,
                "requestId": request_id,
                "success": true,
                "message": "pong",
            }))
        }
        "machine/status" => rpc_ok(json!({
            "type": "machine/status_response",
            "machineId": st.machine_id,
            "success": true,
        })),
        "machine/acp-binary-status" => {
            let agent_type = params
                .get("agentType")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if agent_type.is_empty() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.agentType",
                ));
            }
            let service = Arc::clone(&st.service);
            let agent_owned = agent_type.clone();
            let res = tokio::task::spawn_blocking(move || {
                service.acp_binary_status(&caller, &agent_owned)
            })
            .await;
            match res {
                Ok(Ok(status)) => rpc_ok(format_acp_binary_status_response(&st.machine_id, &status)),
                Ok(Err(err)) => rpc_ok(json!({
                    "type": "machine/acp-binary-status_response",
                    "machineId": st.machine_id,
                    "agentType": agent_type,
                    "success": false,
                    "status": "not-installed",
                    "error": err.to_string(),
                })),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "session/history-read" => {
            let sid_str = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if sid_str.is_empty() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.sessionId",
                ));
            }
            let query_obj = params.get("query").cloned().unwrap_or_else(|| json!({}));
            match execute_history_read_value(
                &st,
                &caller,
                workspace_id,
                SessionId(sid_str),
                query_obj,
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(e) => rpc_port_err(&PortError::new(PortErrorKind::Internal, e)),
            }
        }
        "session/history-write" => {
            let sid_str = params
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let operation = params
                .get("operation")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if sid_str.is_empty() || operation.is_empty() {
                return rpc_port_err(&PortError::new(
                    PortErrorKind::InvalidInput,
                    "missing params.sessionId or params.operation",
                ));
            }
            let write_payload = params.get("payload").cloned().unwrap_or_else(|| json!({}));
            match execute_history_write_value(
                &st,
                workspace_id,
                SessionId(sid_str),
                operation,
                write_payload,
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(e) => rpc_port_err(&PortError::new(PortErrorKind::Internal, e)),
            }
        }
        other => rpc_port_err(&PortError::new(
            PortErrorKind::InvalidInput,
            format!("unsupported machine-rpc method '{other}'"),
        )),
    }
}
