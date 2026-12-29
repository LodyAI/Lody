use crate::mcp_envelope::{
    mcp_envelope_result, mcp_structured_error_result, port_error_to_mcp_result,
};
use crate::mcp_http::McpRequestContext;
use crate::mcp_session_orchestration::render_orchestration_response;
use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, McpChatRequest, McpErrorEnvelope,
    McpOrchestrationOutcome, McpSessionManageAction, McpSessionManageRequest,
    McpSessionReadOutcome, VerifiedPrincipal, parse_lody_agent_role_call,
    parse_lody_mcp_configure_call, parse_lody_session_create_options_call,
    parse_lody_session_manage_call,
};
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) async fn handle_lody_session_create_options(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let req = match parse_lody_session_create_options_call(
        ctx.workspace_id.clone(),
        ctx.session_id.clone(),
        args,
    ) {
        Ok(req) => req,
        Err(err) => return mcp_envelope_result(&json!(McpErrorEnvelope::from_error(err)), true),
    };
    let query = AppQuery::McpSessionCreateOptions { req };
    let res = tokio::task::spawn_blocking(move || service.query(&caller, query)).await;
    render_orchestration_response(res)
}

pub(crate) async fn handle_lody_mcp_configure(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let req =
        match parse_lody_mcp_configure_call(ctx.workspace_id.clone(), ctx.session_id.clone(), args)
        {
            Ok(req) => req,
            Err(err) => {
                return mcp_envelope_result(&json!(McpErrorEnvelope::from_error(err)), true);
            }
        };
    let cmd = AppCommand::McpConfigureServer { req };
    let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
    render_orchestration_response(res)
}

pub(crate) async fn handle_lody_agent_role(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let req =
        match parse_lody_agent_role_call(ctx.workspace_id.clone(), ctx.session_id.clone(), args) {
            Ok(req) => req,
            Err(err) => {
                return mcp_envelope_result(&json!(McpErrorEnvelope::from_error(err)), true);
            }
        };
    let cmd = AppCommand::McpAgentRolePropose { req };
    let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
    render_orchestration_response(res)
}

pub(crate) async fn handle_lody_session_manage(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let req = match parse_lody_session_manage_call(
        ctx.workspace_id.clone(),
        ctx.session_id.clone(),
        args,
    ) {
        Ok(req) => req,
        Err(err) => return mcp_envelope_result(&json!(McpErrorEnvelope::from_error(err)), true),
    };
    let cmd = AppCommand::McpSessionManage { req };
    let res = tokio::task::spawn_blocking(move || service.execute(&caller, cmd)).await;
    render_orchestration_response(res)
}

pub(crate) fn valid_operation_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(crate) async fn handle_session_queue(
    service: Arc<dyn ApplicationService>,
    ctx: &McpRequestContext,
    caller: VerifiedPrincipal,
    args: &Value,
) -> Value {
    let invalid = |msg| mcp_structured_error_result("INVALID_INPUT", msg, false);
    let Some(fields) = args.as_object() else {
        return invalid("expected an object");
    };
    for (key, value) in fields {
        if !matches!(
            key.as_str(),
            "action" | "sessionId" | "userTurnId" | "prompt" | "operationId"
        ) || value.as_str().is_none_or(|s| s.trim().is_empty())
        {
            return invalid("invalid queue arguments");
        }
    }
    let Some(session_id) = args["sessionId"].as_str().map(str::trim) else {
        return invalid("sessionId is required");
    };
    let operation_id = args["operationId"].as_str();
    if operation_id.is_some_and(|id| !valid_operation_id(id)) {
        return invalid("invalid operationId");
    }
    let replacement = match args["action"].as_str() {
        Some("list") => {
            let query = AppQuery::McpListSessionQueue {
                workspace_id: ctx.workspace_id.clone(),
                invoking_session_id: ctx.session_id.clone(),
                session_id: session_id.into(),
            };
            return match tokio::task::spawn_blocking(move || service.query(&caller, query)).await {
                Ok(Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json {
                    mut payload,
                }))) => {
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("ok".to_string(), json!(true));
                    }
                    mcp_envelope_result(&payload, false)
                }
                Ok(Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error { error }))) => {
                    mcp_envelope_result(&json!(McpErrorEnvelope::from_error(error)), true)
                }
                Ok(Ok(AppResponse::SessionQueueListed { items, .. })) => mcp_envelope_result(
                    &json!({"ok":true,"sessionId":session_id,"items":items}),
                    false,
                ),
                Ok(Err(e)) => port_error_to_mcp_result(&e),
                _ => mcp_structured_error_result("INTERNAL_ERROR", "unable to read queue", false),
            };
        }
        Some("withdraw") => None,
        Some("replace") => {
            let (Some(prompt), Some(id)) = (args["prompt"].as_str(), operation_id) else {
                return invalid("replace requires prompt and operationId");
            };
            Some((prompt.trim(), id))
        }
        _ => return invalid("expected list, withdraw or replace"),
    };
    let Some(tid) = args["userTurnId"].as_str().map(str::trim) else {
        return invalid("userTurnId is required");
    };
    let req = McpSessionManageRequest {
        workspace_id: ctx.workspace_id.clone(),
        invoking_session_id: ctx.session_id.clone(),
        action: McpSessionManageAction::WithdrawInput {
            session_id: session_id.into(),
            user_turn_id: tid.into(),
        },
    };
    let host = service.clone();
    let actor = caller.clone();
    let result = tokio::task::spawn_blocking(move || {
        host.execute(&actor, AppCommand::McpSessionManage { req })
    })
    .await;
    let Some((prompt, operation_id)) = replacement else {
        return render_orchestration_response(result);
    };
    let Ok(Ok(AppResponse::McpOrchestration(McpOrchestrationOutcome::Json {
        payload: withdrawal,
    }))) = result
    else {
        return render_orchestration_response(result);
    };
    if !matches!(
        withdrawal["outcome"].as_str(),
        Some("withdrawn" | "already_withdrawn")
    ) {
        return mcp_envelope_result(&json!({"withdrawal":withdrawal}), false);
    }
    // Use the canonical target selected at withdrawal, even if a prefix becomes ambiguous.
    let Some(target) = withdrawal["sessionId"].as_str().filter(|s| !s.is_empty()) else {
        return mcp_structured_error_result("INTERNAL_ERROR", "withdrawal missing target", false);
    };
    let req = McpChatRequest {
        workspace_id: ctx.workspace_id.clone(),
        invoking_session_id: ctx.session_id.clone(),
        session_id: target.into(),
        operation_id: Some(operation_id.into()),
        prompt: prompt.into(),
        source_turn_id: ctx.source_turn_id.as_ref().map(|t| t.0.clone()),
        delivery_mode: None,
        steer_active_turn: None,
        quotes: None,
        mode_id: None,
        model_id: None,
        config_option_values: None,
        mcp_server_ids: None,
        deadline_seconds: None,
        attachments: None,
        items: None,
        defaults: None,
        wait: None,
    };
    let result = tokio::task::spawn_blocking(move || {
        service.execute(&caller, AppCommand::McpSessionChat { req })
    })
    .await;
    match result {
        Ok(Ok(AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload: chat }))) => {
            mcp_envelope_result(&json!({"withdrawal":withdrawal,"chat":chat}), false)
        }
        other => render_orchestration_response(other),
    }
}
