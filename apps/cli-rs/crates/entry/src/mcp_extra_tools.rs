use crate::mcp_envelope::mcp_envelope_result;
use crate::mcp_http::McpRequestContext;
use crate::mcp_session_orchestration::render_orchestration_response;
use lody_app::{
    AppCommand, AppQuery, ApplicationService, McpErrorEnvelope, VerifiedPrincipal,
    parse_lody_agent_role_call, parse_lody_mcp_configure_call,
    parse_lody_session_create_options_call, parse_lody_session_manage_call,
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
