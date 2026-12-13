use crate::error_map::mcp_tool_error_code;
use crate::mcp_http::McpRequestContext;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, McpChatRequest, McpCreateRequest,
    McpErrorEnvelope, McpOperationGetRequest, McpOperationListRequest, McpOrchestrationOutcome,
    McpStructuredError, PortError, PortErrorKind, VerifiedPrincipal,
    parse_lody_operation_cancel_call,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

pub(crate) fn mcp_envelope_result(payload: &Value, is_error: bool) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": payload.to_string(),
            }
        ],
        "isError": is_error,
    })
}

fn mcp_structured_error_result(code: &str, message: impl Into<String>, retryable: bool) -> Value {
    let env = McpErrorEnvelope::from_error(McpStructuredError::new(code, message, retryable));
    mcp_envelope_result(&json!(env), true)
}

fn port_error_to_mcp_result(err: &PortError) -> Value {
    mcp_structured_error_result(mcp_tool_error_code(err), err.message().to_string(), false)
}

fn opt_string_field(args: &Value, key: &str) -> Result<Option<String>, Value> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(mcp_structured_error_result(
            "INVALID_INPUT",
            format!("{key} must be a string"),
            false,
        )),
    }
}

fn opt_bool_field(args: &Value, key: &str) -> Result<Option<bool>, Value> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(mcp_structured_error_result(
            "INVALID_INPUT",
            format!("{key} must be a boolean"),
            false,
        )),
    }
}

fn opt_string_array_field(args: &Value, key: &str) -> Result<Option<Vec<String>>, Value> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return Err(mcp_structured_error_result(
                        "INVALID_INPUT",
                        format!("{key} items must be strings"),
                        false,
                    ));
                };
                out.push(s.to_string());
            }
            Ok(Some(out))
        }
        Some(_) => Err(mcp_structured_error_result(
            "INVALID_INPUT",
            format!("{key} must be an array of strings"),
            false,
        )),
    }
}

fn opt_string_map_field(
    args: &Value,
    key: &str,
) -> Result<Option<BTreeMap<String, String>>, Value> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(obj)) => {
            let mut map = BTreeMap::new();
            for (k, v) in obj {
                let Some(s) = v.as_str() else {
                    return Err(mcp_structured_error_result(
                        "INVALID_INPUT",
                        format!("{key}.{k} must be a string"),
                        false,
                    ));
                };
                map.insert(k.clone(), s.to_string());
            }
            Ok(Some(map))
        }
        Some(_) => Err(mcp_structured_error_result(
            "INVALID_INPUT",
            format!("{key} must be an object"),
            false,
        )),
    }
}

pub(crate) fn render_orchestration_response(
    resp: Result<Result<AppResponse, PortError>, impl std::fmt::Display>,
) -> Value {
    match resp {
        Ok(Ok(AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload }))) => {
            mcp_envelope_result(&payload, false)
        }
        Ok(Ok(AppResponse::McpOrchestration(McpOrchestrationOutcome::Error { error }))) => {
            mcp_envelope_result(&json!(McpErrorEnvelope::from_error(error)), true)
        }
        Ok(Ok(_)) => mcp_structured_error_result(
            "INTERNAL_ERROR",
            "unexpected application response for MCP session orchestration",
            false,
        ),
        Ok(Err(err)) => port_error_to_mcp_result(&err),
        Err(join_err) => mcp_structured_error_result("INTERNAL_ERROR", join_err.to_string(), false),
    }
}

pub(crate) async fn handle_lody_session_create(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let operation_id = match opt_string_field(args, "operationId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let prompt = match opt_string_field(args, "prompt") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let resume = match opt_bool_field(args, "resume") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let standalone = match opt_bool_field(args, "standalone") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let use_current_session_as_parent = match opt_bool_field(args, "useCurrentSessionAsParent") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let agent_config_id = match opt_string_field(args, "agentConfigId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let agent_role_id = match opt_string_field(args, "agentRoleId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let agent_role_machine_id = match opt_string_field(args, "agentRoleMachineId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let title = match opt_string_field(args, "title") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let machine_id = match opt_string_field(args, "machineId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let delivery_mode = match opt_string_field(args, "deliveryMode") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let mode_id = match opt_string_field(args, "modeId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let model_id = match opt_string_field(args, "modelId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let config_option_values = match opt_string_map_field(args, "configOptionValues") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let mcp_server_ids = match opt_string_array_field(args, "mcpServerIds") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let wait = match opt_bool_field(args, "wait") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let session_id = match opt_string_field(args, "sessionId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let adapter_id = match opt_string_field(args, "adapterId") {
        Ok(v) => v,
        Err(e) => return e,
    };

    let source_turn_id = ctx
        .source_turn_id
        .as_ref()
        .map(|t| t.0.trim())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let req = McpCreateRequest {
        workspace_id: ctx.workspace_id.clone(),
        invoking_session_id: ctx.session_id.clone(),
        operation_id,
        prompt,
        resume,
        standalone,
        parent_conversation_id: args.get("parentConversationId").cloned(),
        use_current_session_as_parent,
        work_context: args.get("workContext").cloned(),
        agent_config_id,
        agent_role_id,
        agent_role_machine_id,
        title,
        machine_id,
        delivery_mode,
        mode_id,
        model_id,
        config_option_values,
        mcp_server_ids,
        deadline_seconds: args.get("deadlineSeconds").cloned(),
        attachments: args.get("attachments").cloned(),
        items: args.get("items").cloned(),
        defaults: args.get("defaults").cloned(),
        wait,
        session_id,
        adapter_id,
        source_turn_id,
    };
    let cmd = AppCommand::McpSessionCreate { req };
    let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
    render_orchestration_response(res)
}

pub(crate) async fn handle_lody_session_chat(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let Some(session_id) = (match opt_string_field(args, "sessionId") {
        Ok(v) => v,
        Err(e) => return e,
    })
    .filter(|s| !s.trim().is_empty()) else {
        return mcp_structured_error_result("INVALID_INPUT", "sessionId is required", false);
    };
    let Some(prompt) = (match opt_string_field(args, "prompt") {
        Ok(v) => v,
        Err(e) => return e,
    })
    .filter(|s| !s.trim().is_empty()) else {
        return mcp_structured_error_result(
            "INVALID_INPUT",
            "prompt must be a non-empty string",
            false,
        );
    };
    let operation_id = match opt_string_field(args, "operationId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let delivery_mode = match opt_string_field(args, "deliveryMode") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let steer_active_turn = match opt_bool_field(args, "steerActiveTurn") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let mode_id = match opt_string_field(args, "modeId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let model_id = match opt_string_field(args, "modelId") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let config_option_values = match opt_string_map_field(args, "configOptionValues") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let mcp_server_ids = match opt_string_array_field(args, "mcpServerIds") {
        Ok(v) => v,
        Err(e) => return e,
    };
    let wait = match opt_bool_field(args, "wait") {
        Ok(v) => v,
        Err(e) => return e,
    };

    let source_turn_id = ctx
        .source_turn_id
        .as_ref()
        .map(|t| t.0.trim())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let req = McpChatRequest {
        workspace_id: ctx.workspace_id.clone(),
        invoking_session_id: ctx.session_id.clone(),
        session_id,
        operation_id,
        prompt,
        delivery_mode,
        steer_active_turn,
        quotes: args.get("quotes").cloned(),
        mode_id,
        model_id,
        config_option_values,
        mcp_server_ids,
        deadline_seconds: args.get("deadlineSeconds").cloned(),
        attachments: args.get("attachments").cloned(),
        items: args.get("items").cloned(),
        defaults: args.get("defaults").cloned(),
        wait,
        source_turn_id,
    };
    let cmd = AppCommand::McpSessionChat { req };
    let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
    render_orchestration_response(res)
}

pub(crate) async fn handle_lody_operation(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let sub = args.get("arguments").unwrap_or(&Value::Null);
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let inferred_action = match action {
        Some(a) => a,
        None if sub.get("operationId").is_some() || args.get("operationId").is_some() => "get",
        None => {
            return mcp_structured_error_result("INVALID_INPUT", "action is required", false);
        }
    };

    match inferred_action {
        "get" => {
            let Some(operation_id) = sub
                .get("operationId")
                .or_else(|| args.get("operationId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return mcp_structured_error_result(
                    "INVALID_INPUT",
                    "operationId is required",
                    false,
                );
            };
            let op_id = operation_id.to_string();
            let req = McpOperationGetRequest {
                workspace_id: ctx.workspace_id.clone(),
                invoking_session_id: ctx.session_id.clone(),
                operation_id: op_id.clone(),
            };
            let q = AppQuery::McpOperationGet { req };
            let svc = Arc::clone(&service);
            let caller_c = caller.clone();
            let res = tokio::task::spawn_blocking(move || svc.query(&caller_c, q)).await;
            if let Ok(Err(ref err)) = res
                && err.kind() == PortErrorKind::Unavailable
                && err.message() == "stub"
            {
                let legacy_q = AppQuery::GetOperation {
                    workspace_id: ctx.workspace_id.clone(),
                    operation_id: op_id,
                };
                return match tokio::task::spawn_blocking(move || service.query(&caller, legacy_q))
                    .await
                {
                    Ok(Ok(AppResponse::OperationRead {
                        operation: Some(op),
                    })) => mcp_envelope_result(&json!({ "ok": true, "operation": op }), false),
                    Ok(Ok(AppResponse::OperationRead { operation: None })) => {
                        mcp_structured_error_result(
                            "OPERATION_NOT_FOUND",
                            "Operation not found",
                            false,
                        )
                    }
                    Ok(Ok(_)) => {
                        mcp_structured_error_result("INTERNAL_ERROR", "unexpected response", false)
                    }
                    Ok(Err(e)) => port_error_to_mcp_result(&e),
                    Err(e) => mcp_structured_error_result("INTERNAL_ERROR", e.to_string(), false),
                };
            }
            render_orchestration_response(res)
        }
        "list" => {
            let state = sub
                .get("state")
                .or_else(|| args.get("state"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let limit = sub
                .get("limit")
                .or_else(|| args.get("limit"))
                .and_then(Value::as_u64)
                .map(|n| n as usize);
            let cursor = sub
                .get("cursor")
                .or_else(|| args.get("cursor"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let req = McpOperationListRequest {
                workspace_id: ctx.workspace_id.clone(),
                invoking_session_id: ctx.session_id.clone(),
                state,
                limit,
                cursor,
            };
            let q = AppQuery::McpOperationList { req };
            let svc = Arc::clone(&service);
            let caller_c = caller.clone();
            let res = tokio::task::spawn_blocking(move || svc.query(&caller_c, q)).await;
            if let Ok(Err(ref err)) = res
                && err.kind() == PortErrorKind::Unavailable
                && err.message() == "stub"
            {
                let legacy_q = AppQuery::ListOperations {
                    workspace_id: ctx.workspace_id.clone(),
                    parent_session_id: Some(ctx.session_id.clone()),
                    limit: limit.unwrap_or(20),
                };
                return match tokio::task::spawn_blocking(move || service.query(&caller, legacy_q))
                    .await
                {
                    Ok(Ok(AppResponse::OperationsListed { operations })) => {
                        mcp_envelope_result(&json!({ "ok": true, "operations": operations }), false)
                    }
                    Ok(Ok(_)) => {
                        mcp_structured_error_result("INTERNAL_ERROR", "unexpected response", false)
                    }
                    Ok(Err(e)) => port_error_to_mcp_result(&e),
                    Err(e) => mcp_structured_error_result("INTERNAL_ERROR", e.to_string(), false),
                };
            }
            render_orchestration_response(res)
        }
        other => mcp_structured_error_result(
            "INVALID_INPUT",
            format!("unsupported lody_operation action: {other}"),
            false,
        ),
    }
}

pub(crate) async fn handle_lody_operation_cancel(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let req = match parse_lody_operation_cancel_call(
        ctx.workspace_id.clone(),
        ctx.session_id.clone(),
        args,
    ) {
        Ok(req) => req,
        Err(err) => {
            return mcp_envelope_result(&json!(McpErrorEnvelope::from_error(err)), true);
        }
    };
    let cmd = AppCommand::McpOperationCancel { req };
    let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
    render_orchestration_response(res)
}
