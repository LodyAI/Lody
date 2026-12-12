use crate::error_map;
use crate::history_ipc::{execute_history_read_value, execute_history_write_value};
#[cfg(test)]
use crate::host::parse_dispatch_turn_payload;
use crate::host::{dispatch_machine_rpc_value, execute_machine_status};
use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use lody_app::{
    ErrorCode, PortError, PortErrorKind, PortResult, RemoteE2eeRpcEnvelope, SessionId, UserId,
    VerifiedPrincipal, WorkspaceId,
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

fn parse_optional_nonempty_str(obj: &Value, key: &str) -> PortResult<Option<String>> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("{key} must not be empty"),
                ));
            }
            Ok(Some(trimmed.to_string()))
        }
        Some(_) => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("{key} must be a string"),
        )),
    }
}

fn prepare_local_project_control_request(
    st: &ServerState,
    params: &Value,
    explicit_workspace_id: Option<&str>,
    owner_session_id: Option<&str>,
) -> PortResult<Value> {
    if owner_session_id.is_some() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "ownerSessionId cannot invoke local-project/control",
        ));
    }
    let Some(req_obj) = params.get("request").and_then(Value::as_object) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing params.request",
        ));
    };
    let mut req_map = req_obj.clone();
    let req_type = match req_map.get("type").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => raw.trim().to_string(),
        _ => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "missing params.request.type",
            ));
        }
    };

    if let Some(inner_mid) =
        parse_optional_nonempty_str(&Value::Object(req_map.clone()), "machineId")?
        && inner_mid != st.machine_id
    {
        return Err(PortError::with_code(
            ErrorCode::MachineIdMismatch,
            "machine_id_mismatch",
        ));
    }

    let inner_ws = match req_map
        .get("workspaceId")
        .or_else(|| req_map.get("workspace"))
    {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "params.request.workspaceId must not be empty",
                ));
            }
            Some(trimmed.to_string())
        }
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "params.request.workspaceId must be a string",
            ));
        }
    };

    if let (Some(outer_ws), Some(inner)) = (explicit_workspace_id, inner_ws.as_deref())
        && outer_ws != inner
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "local-project/control workspaceId mismatch",
        ));
    }

    if inner_ws.is_none()
        && let Some(outer_ws) = explicit_workspace_id
        && matches!(
            req_type.as_str(),
            "local-project/git-state"
                | "local-project/list-branches"
                | "local-project/search-files"
                | "local-project/list-files"
                | "local-project/list-dir"
                | "local-project/read-file"
                | "local-project/checkout-branch"
                | "local-project/list-skills"
                | "worktree/list-files"
                | "worktree/read-file"
        )
    {
        req_map.insert(
            "workspaceId".to_string(),
            Value::String(outer_ws.to_string()),
        );
    }

    Ok(Value::Object(req_map))
}

pub(crate) async fn handle_machine_rpc(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    if !payload.is_object() {
        return rpc_port_err(&PortError::new(
            PortErrorKind::InvalidInput,
            "request body must be a JSON object",
        ));
    }
    match parse_optional_nonempty_str(&payload, "machineId") {
        Ok(Some(req_machine)) if req_machine != st.machine_id => {
            return rpc_port_err(&PortError::with_code(
                ErrorCode::MachineIdMismatch,
                "machine_id_mismatch",
            ));
        }
        Ok(_) => {}
        Err(err) => return rpc_port_err(&err),
    }
    let method = match parse_optional_nonempty_str(&payload, "method") {
        Ok(Some(m)) => m,
        Ok(None) => {
            return rpc_port_err(&PortError::new(
                PortErrorKind::InvalidInput,
                "missing method",
            ));
        }
        Err(err) => return rpc_port_err(&err),
    };
    let explicit_workspace_id = match parse_optional_nonempty_str(&payload, "workspaceId") {
        Ok(ws) => ws,
        Err(err) => return rpc_port_err(&err),
    };
    let owner_session_id = match parse_optional_nonempty_str(&payload, "ownerSessionId") {
        Ok(sid) => sid,
        Err(err) => return rpc_port_err(&err),
    };
    let params = match payload.get("params") {
        None | Some(Value::Null) => Value::Object(serde_json::Map::new()),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => {
            return rpc_port_err(&PortError::new(
                PortErrorKind::InvalidInput,
                "params must be a JSON object",
            ));
        }
    };
    let workspace_id = WorkspaceId(
        explicit_workspace_id
            .clone()
            .unwrap_or_else(|| "local".to_string()),
    );
    let user_id = params
        .get("userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| UserId(s.to_string()))
        .or_else(|| Some(UserId(st.local_user_id.clone())));
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: user_id,
    };

    match method.as_str() {
        "machine/status" => {
            match execute_machine_status(
                Arc::clone(&st.service),
                &st.machine_id,
                caller,
                &params,
                Some((&st.data_dir, &st.version)),
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(err) => rpc_port_err(&err),
            }
        }
        "session/live-status"
        | "session/dispatch-turn"
        | "session/cancel"
        | "session/steer"
        | "machine/ping"
        | "machine/acp-binary-status" => {
            match dispatch_machine_rpc_value(
                Arc::clone(&st.service),
                &st.machine_id,
                caller,
                workspace_id,
                &method,
                owner_session_id.as_deref(),
                &params,
            )
            .await
            {
                Ok(val) => rpc_ok(val),
                Err(err) => rpc_port_err(&err),
            }
        }
        "local-project/control" => {
            let req_value = match prepare_local_project_control_request(
                &st,
                &params,
                explicit_workspace_id.as_deref(),
                owner_session_id.as_deref(),
            ) {
                Ok(val) => val,
                Err(err) => return rpc_port_err(&err),
            };
            match crate::project_ipc::handle_project_control_inner(Arc::clone(&st), req_value).await
            {
                Ok(Json(val)) => rpc_ok(val),
                Err((StatusCode::BAD_REQUEST, msg)) => {
                    rpc_port_err(&PortError::new(PortErrorKind::InvalidInput, msg))
                }
                Err((_, msg)) => rpc_port_err(&PortError::new(PortErrorKind::Internal, msg)),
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
