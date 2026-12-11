use crate::acp_ipc::format_acp_binary_status_response;
use crate::error_map;
use crate::history_ipc::{execute_history_read_value, execute_history_write_value};
use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use lody_app::{
    AppCommand, ErrorCode, LoroPendingUserTurn, PortError, PortErrorKind, RemoteE2eeRpcEnvelope,
    SessionId, VerifiedPrincipal, WorkspaceId,
};
use lody_wire::{
    LocalMachineRpcOkResponse, MachineAcpBinaryStatusResponse, MachinePingResponse,
    MachineStatusResponse, SessionCancelResponse, SessionDispatchTurnResponse,
    SessionLiveActivityWire, SessionLiveStateWire, SessionLiveStatusErrResponse,
    SessionLiveStatusOkResponse,
};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

pub(crate) fn parse_dispatch_turn_payload(
    payload: &Value,
) -> Result<(String, LoroPendingUserTurn), (String, String, String)> {
    let sid_str = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let user_turn_id = payload
        .get("userTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if sid_str.is_empty() || user_turn_id.is_empty() {
        return Err((
            sid_str,
            user_turn_id,
            "missing sessionId or userTurnId".to_string(),
        ));
    }
    let Some(input_cfg) = payload.get("inputConfig").and_then(Value::as_object) else {
        return Err((
            sid_str,
            user_turn_id,
            "Dispatch turn input config could not be parsed.".to_string(),
        ));
    };
    let prompt_from_cfg = input_cfg
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let input_blocks = input_cfg
        .get("inputBlocks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let prompt = if !prompt_from_cfg.is_empty() {
        prompt_from_cfg
    } else {
        input_blocks
            .iter()
            .filter(|i| i.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|i| i.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let mut config_option_values = BTreeMap::new();
    if let Some(obj) = input_cfg
        .get("configOptionValues")
        .and_then(Value::as_object)
    {
        for (k, v) in obj {
            if !v.is_null() {
                config_option_values.insert(k.clone(), v.clone());
            }
        }
    }
    let turn = LoroPendingUserTurn {
        turn_id: user_turn_id,
        user_id: payload
            .get("userId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        prompt,
        input_blocks,
        cli_type: input_cfg
            .get("cliType")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        agent_type: input_cfg
            .get("agentType")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        mode_id: input_cfg
            .get("modeId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        model_id: input_cfg
            .get("modelId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        config_option_values,
        status: "pending".to_string(),
    };
    Ok((sid_str, turn))
}

pub(crate) async fn execute_dispatch_turn(
    st: &Arc<ServerState>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    payload: &Value,
) -> SessionDispatchTurnResponse {
    let (sid_str, turn) = match parse_dispatch_turn_payload(payload) {
        Ok(parsed) => parsed,
        Err((sid, tid, err)) => return SessionDispatchTurnResponse::err(sid, tid, err),
    };
    let user_turn_id = turn.turn_id.clone();
    let service = Arc::clone(&st.service);
    let session_id = SessionId(sid_str.clone());
    let res = tokio::task::spawn_blocking(move || {
        service.dispatch_session_turn(&caller, &workspace_id, &session_id, turn)
    })
    .await;
    match res {
        Ok(Ok(disposition)) => {
            SessionDispatchTurnResponse::with_disposition(sid_str, user_turn_id, disposition)
        }
        Ok(Err(err)) => SessionDispatchTurnResponse::err(sid_str, user_turn_id, err.to_string()),
        Err(err) => SessionDispatchTurnResponse::err(sid_str, user_turn_id, err.to_string()),
    }
}

fn rpc_ok<T: Serialize>(result: T) -> axum::response::Response {
    (StatusCode::OK, Json(LocalMachineRpcOkResponse::new(result))).into_response()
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
        return rpc_port_err(&PortError::new(
            PortErrorKind::InvalidInput,
            "missing method",
        ));
    }
    let ws_str = payload
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local");
    let workspace_id = WorkspaceId(ws_str.to_string());
    let params = payload
        .get("params")
        .cloned()
        .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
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
                Ok(Ok(live)) => rpc_ok(SessionLiveStatusOkResponse::new(
                    st.machine_id.clone(),
                    sid_str,
                    SessionLiveStateWire::from_status_str(&live.state),
                    live.observed_at_ms,
                    live.reason,
                    live.activity.map(SessionLiveActivityWire::from),
                )),
                Ok(Err(err)) => rpc_ok(SessionLiveStatusErrResponse::new(
                    st.machine_id.clone(),
                    sid_str,
                    err.to_string(),
                )),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "session/dispatch-turn" => {
            rpc_ok(execute_dispatch_turn(&st, caller, workspace_id, &params).await)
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
            let pause_inbox = params
                .get("pauseInbox")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let service = Arc::clone(&st.service);
            let cmd = AppCommand::CancelSession {
                workspace_id,
                session_id: SessionId(sid_str.clone()),
                pause_inbox,
            };
            let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
            match res {
                Ok(Ok(_)) => rpc_ok(SessionCancelResponse::ok(sid_str)),
                Ok(Err(err)) => rpc_ok(SessionCancelResponse::err(sid_str, err.to_string())),
                Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
            }
        }
        "machine/ping" => {
            let request_id = params
                .get("requestId")
                .and_then(Value::as_str)
                .unwrap_or("ping")
                .to_string();
            rpc_ok(MachinePingResponse::pong(st.machine_id.clone(), request_id))
        }
        "machine/status" => rpc_ok(MachineStatusResponse::ok(st.machine_id.clone(), None, None)),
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
                Ok(Ok(status)) => {
                    rpc_ok(format_acp_binary_status_response(&st.machine_id, &status))
                }
                Ok(Err(err)) => rpc_ok(MachineAcpBinaryStatusResponse {
                    kind: "machine/acp-binary-status_response".to_string(),
                    machine_id: st.machine_id.clone(),
                    agent_type,
                    success: false,
                    status: "not-installed".to_string(),
                    command: None,
                    platform_arch: None,
                    install_path: None,
                    version: None,
                    current: None,
                    required: None,
                    error: Some(err.to_string()),
                }),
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
            let query_obj = params
                .get("query")
                .cloned()
                .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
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
            let write_payload = params
                .get("payload")
                .cloned()
                .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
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

pub(crate) async fn handle_e2ee_remote_rpc(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(envelope): Json<RemoteE2eeRpcEnvelope>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let service = Arc::clone(&st.service);
    let res = tokio::task::spawn_blocking(move || service.execute_remote_e2ee_rpc(envelope)).await;
    match res {
        Ok(Ok(val)) => rpc_ok(val),
        Ok(Err(err)) => rpc_port_err(&err),
        Err(err) => rpc_port_err(&PortError::new(PortErrorKind::Internal, err.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_dispatch_turn_payload_extracts_prompt_and_response_is_strict() {
        let payload = json!({
            "sessionId": "s-1",
            "userTurnId": "t-1",
            "userId": "u-1",
            "inputConfig": {
                "prompt": "hi",
                "cliType": "builtin",
                "agentType": "claude",
                "modelId": "sonnet",
            }
        });
        let (sid, turn) = parse_dispatch_turn_payload(&payload).expect("parse dispatch turn");
        assert_eq!(sid, "s-1");
        assert_eq!(turn.turn_id, "t-1");
        assert_eq!(turn.prompt, "hi");
        assert_eq!(turn.model_id.as_deref(), Some("sonnet"));

        let resp = SessionDispatchTurnResponse::with_disposition("s-1", "t-1", "accepted");
        let val = serde_json::to_value(&resp).expect("serialize response");
        assert_eq!(val["type"], "session/dispatch-turn_response");
        assert_eq!(val["sessionId"], "s-1");
        assert_eq!(val["userTurnId"], "t-1");
        assert_eq!(val["accepted"], true);
        assert_eq!(val["disposition"], "accepted");
        assert!(val.get("error").is_none());
    }
}
