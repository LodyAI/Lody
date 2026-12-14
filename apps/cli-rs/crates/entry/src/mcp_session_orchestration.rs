use crate::mcp_envelope::{
    mcp_envelope_result, mcp_structured_error_result, port_error_to_mcp_result,
};
use crate::mcp_http::McpRequestContext;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, McpChatRequest, McpCreateRequest,
    McpErrorEnvelope, McpOperationGetRequest, McpOperationListRequest, McpOrchestrationOutcome,
    PortError, VerifiedPrincipal, parse_lody_operation_cancel_call,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Reads an optional typed argument; `null` and absence are both `None`.
fn field<T: DeserializeOwned>(args: &Value, key: &str) -> Result<Option<T>, Value> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => T::deserialize(v).map(Some).map_err(|e| {
            mcp_structured_error_result("INVALID_INPUT", format!("{key}: {e}"), false)
        }),
    }
}

fn trusted_source_turn_id(ctx: &McpRequestContext) -> Option<String> {
    ctx.source_turn_id
        .as_ref()
        .map(|t| t.0.trim())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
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

fn parse_create_request(ctx: &McpRequestContext, args: &Value) -> Result<McpCreateRequest, Value> {
    Ok(McpCreateRequest {
        workspace_id: ctx.workspace_id.clone(),
        invoking_session_id: ctx.session_id.clone(),
        operation_id: field(args, "operationId")?,
        prompt: field(args, "prompt")?,
        resume: field(args, "resume")?,
        standalone: field(args, "standalone")?,
        parent_conversation_id: args.get("parentConversationId").cloned(),
        use_current_session_as_parent: field(args, "useCurrentSessionAsParent")?,
        work_context: args.get("workContext").cloned(),
        agent_config_id: field(args, "agentConfigId")?,
        agent_role_id: field(args, "agentRoleId")?,
        agent_role_machine_id: field(args, "agentRoleMachineId")?,
        title: field(args, "title")?,
        machine_id: field(args, "machineId")?,
        delivery_mode: field(args, "deliveryMode")?,
        mode_id: field(args, "modeId")?,
        model_id: field(args, "modelId")?,
        config_option_values: field::<BTreeMap<String, String>>(args, "configOptionValues")?,
        mcp_server_ids: field::<Vec<String>>(args, "mcpServerIds")?,
        deadline_seconds: args.get("deadlineSeconds").cloned(),
        attachments: args.get("attachments").cloned(),
        items: args.get("items").cloned(),
        defaults: args.get("defaults").cloned(),
        wait: field(args, "wait")?,
        session_id: field(args, "sessionId")?,
        adapter_id: field(args, "adapterId")?,
        source_turn_id: trusted_source_turn_id(ctx),
    })
}

fn parse_chat_request(ctx: &McpRequestContext, args: &Value) -> Result<McpChatRequest, Value> {
    let Some(session_id) = field::<String>(args, "sessionId")?.filter(|s| !s.trim().is_empty())
    else {
        return Err(mcp_structured_error_result(
            "INVALID_INPUT",
            "sessionId is required",
            false,
        ));
    };
    let Some(prompt) = field::<String>(args, "prompt")?.filter(|s| !s.trim().is_empty()) else {
        return Err(mcp_structured_error_result(
            "INVALID_INPUT",
            "prompt must be a non-empty string",
            false,
        ));
    };
    Ok(McpChatRequest {
        workspace_id: ctx.workspace_id.clone(),
        invoking_session_id: ctx.session_id.clone(),
        session_id,
        operation_id: field(args, "operationId")?,
        prompt,
        delivery_mode: field(args, "deliveryMode")?,
        steer_active_turn: field(args, "steerActiveTurn")?,
        quotes: args.get("quotes").cloned(),
        mode_id: field(args, "modeId")?,
        model_id: field(args, "modelId")?,
        config_option_values: field::<BTreeMap<String, String>>(args, "configOptionValues")?,
        mcp_server_ids: field::<Vec<String>>(args, "mcpServerIds")?,
        deadline_seconds: args.get("deadlineSeconds").cloned(),
        attachments: args.get("attachments").cloned(),
        items: args.get("items").cloned(),
        defaults: args.get("defaults").cloned(),
        wait: field(args, "wait")?,
        source_turn_id: trusted_source_turn_id(ctx),
    })
}

pub(crate) async fn handle_lody_session_create(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let req = match parse_create_request(ctx, args) {
        Ok(req) => req,
        Err(err) => return err,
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
    let req = match parse_chat_request(ctx, args) {
        Ok(req) => req,
        Err(err) => return err,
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
            let req = McpOperationGetRequest {
                workspace_id: ctx.workspace_id.clone(),
                invoking_session_id: ctx.session_id.clone(),
                operation_id: operation_id.to_string(),
            };
            let q = AppQuery::McpOperationGet { req };
            let res = tokio::task::spawn_blocking(move || service.query(&caller, q)).await;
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
            let res = tokio::task::spawn_blocking(move || service.query(&caller, q)).await;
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
