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

fn parse_config_option_values(args: &Value) -> Result<Option<BTreeMap<String, Value>>, Value> {
    let Some(raw) = args.get("configOptionValues").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let Some(obj) = raw.as_object() else {
        return Err(mcp_structured_error_result(
            "INVALID_INPUT",
            "configOptionValues must be an object",
            false,
        ));
    };
    let mut out = BTreeMap::new();
    for (k, v) in obj {
        if !(v.is_string() || v.is_boolean()) {
            return Err(mcp_structured_error_result(
                "INVALID_INPUT",
                format!("configOptionValues.{k} must be a string or boolean"),
                false,
            ));
        }
        out.insert(k.clone(), v.clone());
    }
    Ok(Some(out))
}

fn pack_defaults_with_meta(ctx: &McpRequestContext, args: &Value) -> Option<Value> {
    let mut meta = serde_json::Map::new();
    for key in [
        "timeoutSeconds",
        "reasoningEffort",
        "fastMode",
        "speedTier",
        "planMode",
    ] {
        if let Some(val) = args.get(key).filter(|v| !v.is_null()) {
            meta.insert(key.to_string(), val.clone());
        }
    }
    let workdir = ctx.workdir.trim();
    if !workdir.is_empty() {
        meta.insert(
            "callerWorkdir".to_string(),
            Value::String(workdir.to_string()),
        );
    }
    let raw_defaults = args.get("defaults").filter(|v| !v.is_null()).cloned();
    if meta.is_empty() {
        return raw_defaults;
    }
    let mut carrier = serde_json::Map::new();
    carrier.insert("__lodyMeta".to_string(), Value::Object(meta));
    if let Some(raw) = raw_defaults {
        carrier.insert("__lodyRawDefaults".to_string(), raw);
    }
    Some(Value::Object(carrier))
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
        config_option_values: parse_config_option_values(args)?,
        mcp_server_ids: field::<Vec<String>>(args, "mcpServerIds")?,
        deadline_seconds: args.get("deadlineSeconds").cloned(),
        attachments: args.get("attachments").cloned(),
        items: args.get("items").cloned(),
        defaults: pack_defaults_with_meta(ctx, args),
        wait: field(args, "wait")?,
        session_id: field(args, "sessionId")?,
        adapter_id: field(args, "adapterId")?,
        source_turn_id: trusted_source_turn_id(ctx),
    })
}

fn parse_chat_request(ctx: &McpRequestContext, args: &Value) -> Result<McpChatRequest, Value> {
    let has_batch_inputs = args.get("items").is_some_and(|v| !v.is_null())
        || args.get("defaults").is_some_and(|v| !v.is_null());
    let has_attachments = args
        .get("attachments")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty());

    let session_id = match field::<String>(args, "sessionId")?.filter(|s| !s.trim().is_empty()) {
        Some(s) => s,
        None if has_batch_inputs => String::new(),
        None => {
            return Err(mcp_structured_error_result(
                "INVALID_INPUT",
                "sessionId is required",
                false,
            ));
        }
    };
    let prompt = match field::<String>(args, "prompt")? {
        Some(p) if !p.trim().is_empty() => p,
        Some(_) if has_batch_inputs || has_attachments => String::new(),
        None if has_batch_inputs || has_attachments => String::new(),
        _ => {
            return Err(mcp_structured_error_result(
                "INVALID_INPUT",
                "prompt must be a non-empty string",
                false,
            ));
        }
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
        config_option_values: parse_config_option_values(args)?,
        mcp_server_ids: field::<Vec<String>>(args, "mcpServerIds")?,
        deadline_seconds: args.get("deadlineSeconds").cloned(),
        attachments: args.get("attachments").cloned(),
        items: args.get("items").cloned(),
        defaults: pack_defaults_with_meta(ctx, args),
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
        None if sub.get("batchId").is_some() || args.get("batchId").is_some() => "batch",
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
                batch_id: None,
            };
            let q = AppQuery::McpOperationList { req };
            let res = tokio::task::spawn_blocking(move || service.query(&caller, q)).await;
            render_orchestration_response(res)
        }
        "batch" => {
            let Some(batch_id) = sub
                .get("batchId")
                .or_else(|| args.get("batchId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
            else {
                return mcp_structured_error_result("INVALID_INPUT", "batchId is required", false);
            };
            let limit_val = sub.get("limit").or_else(|| args.get("limit"));
            let limit = match limit_val {
                None | Some(Value::Null) => None,
                Some(v) => match v.as_u64() {
                    Some(n) if n >= 1 => Some(n as usize),
                    _ => {
                        return mcp_structured_error_result(
                            "INVALID_INPUT",
                            "limit must be a positive integer",
                            false,
                        );
                    }
                },
            };
            let cursor = match sub.get("cursor").or_else(|| args.get("cursor")) {
                None | Some(Value::Null) => None,
                Some(v) => match v.as_str() {
                    Some(s) => Some(s.to_string()),
                    None => {
                        return mcp_structured_error_result(
                            "INVALID_INPUT",
                            "cursor must be a string",
                            false,
                        );
                    }
                },
            };
            let req = McpOperationListRequest {
                workspace_id: ctx.workspace_id.clone(),
                invoking_session_id: ctx.session_id.clone(),
                state: None,
                limit,
                cursor,
                batch_id: Some(batch_id),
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
