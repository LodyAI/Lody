use crate::error_map;
use crate::history_ipc::{execute_history_read_value, execute_history_write_value};
use crate::host::dispatch_machine_rpc_value;
#[cfg(test)]
use crate::host::parse_dispatch_turn_payload;
use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use lody_app::{
    ErrorCode, PortError, PortErrorKind, RemoteE2eeRpcEnvelope, SessionId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_wire::LocalMachineRpcOkResponse;
#[cfg(test)]
use lody_wire::SessionDispatchTurnResponse;
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;

pub(crate) async fn execute_dispatch_turn(
    st: &Arc<ServerState>,
    caller: VerifiedPrincipal,
    workspace_id: WorkspaceId,
    payload: &Value,
) -> Value {
    dispatch_machine_rpc_value(
        Arc::clone(&st.service),
        &st.machine_id,
        caller,
        workspace_id,
        "session/dispatch-turn",
        None,
        payload,
    )
    .await
    .unwrap_or_else(|e| serde_json::json!({ "error": e.to_string() }))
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
        "session/live-status"
        | "session/dispatch-turn"
        | "session/cancel"
        | "session/steer"
        | "machine/ping"
        | "machine/status"
        | "machine/acp-binary-status" => {
            match dispatch_machine_rpc_value(
                Arc::clone(&st.service),
                &st.machine_id,
                caller,
                workspace_id,
                method,
                None,
                &params,
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(err) => rpc_port_err(&err),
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
                "agentConfigId": "  cfg-claude-1  ",
                "cliType": "builtin",
                "agentType": "claude",
                "modelId": "sonnet",
                "mcpServerIds": [" docs ", "search"],
            }
        });
        let (sid, turn) = parse_dispatch_turn_payload(&payload).expect("parse dispatch turn");
        assert_eq!(sid, "s-1");
        assert_eq!(turn.turn_id, "t-1");
        assert_eq!(turn.prompt, "hi");
        assert_eq!(turn.agent_config_id.as_deref(), Some("cfg-claude-1"));
        assert_eq!(turn.model_id.as_deref(), Some("sonnet"));
        assert_eq!(turn.mcp_server_ids, ["docs", "search"]);

        let blank_cfg_payload = json!({
            "sessionId": "s-1",
            "userTurnId": "t-2",
            "inputConfig": {
                "prompt": "hi",
                "agentConfigId": "   "
            }
        });
        let (_, blank_turn) =
            parse_dispatch_turn_payload(&blank_cfg_payload).expect("parse blank agentConfigId");
        assert_eq!(blank_turn.agent_config_id, None);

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
