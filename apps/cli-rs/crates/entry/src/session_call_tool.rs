use crate::ipc::ServerState;
use crate::mcp_http::{McpDispatcher, McpRequestContext};
use lody_app::{
    ApplicationService, ErrorCode, PortError, PortErrorKind, PortResult, SessionId,
    SessionToolAccountBinding, UserId, VerifiedPrincipal, WorkspaceId,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub const MAX_SESSION_CALL_TOOL_NAME_LEN: usize = 100;
pub const MAX_SESSION_CALL_TOOL_ARGUMENTS_BYTES: usize = 256 * 1024;

/// Normalized MCP tool execution output returned by the shared `session/call-tool` bridge.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionToolBridgeOutput {
    pub content: Vec<Value>,
    pub is_error: bool,
}

impl SessionToolBridgeOutput {
    /// Converts the output into the canonical TS `SessionToolResultSchema` payload.
    pub fn into_machine_rpc_result(self) -> Value {
        json!({
            "type": "session/tool-result",
            "content": self.content,
            "isError": self.is_error,
        })
    }
}

/// Inputs for executing a session-scoped daemon tool through the shared MCP dispatcher bridge.
pub struct SessionCallToolRequest<'a> {
    pub service: Arc<dyn ApplicationService>,
    pub dispatcher: &'a McpDispatcher,
    pub caller: &'a VerifiedPrincipal,
    pub expected_machine_id: &'a str,
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub expected_turn_id: Option<&'a str>,
    pub tool_name: &'a str,
    pub arguments: &'a Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MachineRpcSessionCallToolParams {
    session_id: String,
    name: String,
    arguments: serde_json::Map<String, Value>,
}

fn validate_session_tool_inputs(
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    expected_turn_id: Option<&str>,
    tool_name: &str,
    arguments: &Value,
) -> PortResult<()> {
    if workspace_id.0.trim().is_empty() || session_id.0.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId and sessionId must not be empty",
        ));
    }
    if workspace_id.0.trim() == "*" {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "workspaceId must be an explicit non-wildcard workspace",
        ));
    }
    if tool_name.trim().is_empty() || tool_name.len() > MAX_SESSION_CALL_TOOL_NAME_LEN {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "session tool name must be 1..=100 characters",
        ));
    }
    if let Some(tid) = expected_turn_id
        && tid.trim().is_empty()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "turnId must not be empty",
        ));
    }
    if !arguments.is_object() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "session tool arguments must be a JSON object",
        ));
    }
    let encoded_len = serde_json::to_vec(arguments)
        .map_err(|e| PortError::from_source(PortErrorKind::InvalidInput, e.to_string(), e))?
        .len();
    if encoded_len > MAX_SESSION_CALL_TOOL_ARGUMENTS_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Session tool arguments exceed 256 KiB",
        ));
    }
    Ok(())
}

fn parse_session_tool_output(result: &Value) -> PortResult<SessionToolBridgeOutput> {
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let Some(content_items) = result.get("content").and_then(Value::as_array) else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "MCP session tool reply missing content array",
        ));
    };
    let mut normalized = Vec::with_capacity(content_items.len());
    for item in content_items {
        let Some(obj) = item.as_object() else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "MCP session tool content entry must be an object",
            ));
        };
        let item_type = obj.get("type").and_then(Value::as_str);
        let text = obj.get("text").and_then(Value::as_str);
        if item_type != Some("text") || text.is_none() {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "MCP session tool content entry must be text",
            ));
        }
        normalized.push(json!({
            "type": "text",
            "text": text.unwrap_or_default(),
        }));
    }
    Ok(SessionToolBridgeOutput {
        content: normalized,
        is_error,
    })
}

fn is_allowed_session_tool(dispatcher: &McpDispatcher, tool_name: &str, arguments: &Value) -> bool {
    if tool_name == "lody_help" {
        return false;
    }
    if tool_name == "lody_session_manage"
        && arguments
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            == Some("share")
    {
        return false;
    }
    dispatcher.is_builtin_tool(tool_name)
}

/// Verifies active session ownership/context via `ApplicationService` and dispatches the
/// allowlisted session/catalog tool through the shared `McpDispatcher`.
pub async fn execute_session_call_tool(
    req: SessionCallToolRequest<'_>,
) -> PortResult<SessionToolBridgeOutput> {
    validate_session_tool_inputs(
        &req.workspace_id,
        &req.session_id,
        req.expected_turn_id,
        req.tool_name,
        req.arguments,
    )?;

    let service_for_ctx = Arc::clone(&req.service);
    let caller_for_ctx = req.caller.clone();
    let ws_for_ctx = req.workspace_id.clone();
    let sid_for_ctx = req.session_id.clone();
    let resolved = tokio::task::spawn_blocking(move || {
        service_for_ctx.resolve_session_tool_invocation_context(
            &caller_for_ctx,
            &ws_for_ctx,
            &sid_for_ctx,
        )
    })
    .await
    .map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            "session tool context resolution task failed",
            e,
        )
    })??;

    if resolved.machine_id.0 != req.expected_machine_id {
        return Err(PortError::with_code(
            ErrorCode::MachineIdMismatch,
            "machine_id_mismatch",
        ));
    }
    if resolved.workspace_id != req.workspace_id || resolved.session_id != req.session_id {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Session tool scope mismatch",
        ));
    }
    if let Some(expected_tid) = req.expected_turn_id
        && resolved.turn_id.as_ref().map(|t| t.0.as_str()) != Some(expected_tid.trim())
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Session tool turnId does not match active invocation",
        ));
    }
    if req
        .arguments
        .as_object()
        .is_some_and(|obj| obj.get("attachments").is_some_and(|v| !v.is_null()))
        && resolved.workdir.is_none()
    {
        return Err(PortError::with_code(
            ErrorCode::WorkdirUnavailable,
            "Requester Session workspace is unavailable",
        ));
    }

    let effective_workdir = resolved.workdir.unwrap_or(resolved.fallback_workdir);
    let ctx = McpRequestContext {
        session_id: resolved.session_id.clone(),
        workspace_id: resolved.workspace_id.clone(),
        machine_id: resolved.machine_id.0.clone(),
        workdir: effective_workdir.to_string_lossy().into_owned(),
        source_turn_id: resolved.turn_id.clone(),
    };
    let agent_principal = VerifiedPrincipal::AgentSession {
        workspace_id: resolved.workspace_id,
        session_id: resolved.session_id,
        machine_id: resolved.machine_id,
        account_id: Some(resolved.requester_user_id),
    };

    if !is_allowed_session_tool(req.dispatcher, req.tool_name, req.arguments) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unsupported daemon Session tool: {}", req.tool_name),
        ));
    }

    let svc_for_exp = Arc::clone(&req.service);
    let caller_for_exp = agent_principal.clone();
    let ws_for_exp = ctx.workspace_id.clone();
    let sid_for_exp = ctx.session_id.clone();
    let exposure = tokio::task::spawn_blocking(move || {
        svc_for_exp.resolve_bot_tools_exposure(&caller_for_exp, &ws_for_exp, &sid_for_exp)
    })
    .await
    .map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            "session tool exposure resolution task failed",
            e,
        )
    })?;
    if !lody_ports::is_tool_allowed_for_bot_exposure(exposure, req.tool_name) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "Tool \"{}\" is not permitted in this conversation",
                req.tool_name
            ),
        ));
    }

    let result = req
        .dispatcher
        .call_tool(&ctx, &agent_principal, req.tool_name, req.arguments)
        .await;
    parse_session_tool_output(&result)
}

pub(crate) async fn handle_machine_rpc_session_call_tool(
    st: &Arc<ServerState>,
    workspace_id: &WorkspaceId,
    owner_session_id: Option<&str>,
    params: &Value,
) -> PortResult<Value> {
    let parsed: MachineRpcSessionCallToolParams = serde_json::from_value(params.clone())
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, format!("invalid params: {e}")))?;
    let trimmed_sid = parsed.session_id.trim();
    if trimmed_sid.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "missing params.sessionId",
        ));
    }
    let Some(owner_sid) = owner_session_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Session tool scope mismatch",
        ));
    };
    if owner_sid != trimmed_sid {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Session tool scope mismatch",
        ));
    }
    // Never allow `params.userId` or stale machine registration owner to replace the active
    // connected login account. In connected mode, bind strictly to `Authenticated(login_uid)`.
    let svc_for_account = Arc::clone(&st.service);
    let ws_for_account = workspace_id.clone();
    let binding = tokio::task::spawn_blocking(move || {
        svc_for_account.resolve_session_tool_account_binding(&ws_for_account)
    })
    .await
    .map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            "session tool account binding task failed",
            e,
        )
    })??;
    let bound_uid = match binding {
        SessionToolAccountBinding::Authenticated(uid) => uid,
        SessionToolAccountBinding::Unauthenticated => {
            return Err(PortError::new(
                PortErrorKind::Unauthorized,
                "Session tool requires an authenticated account",
            ));
        }
        SessionToolAccountBinding::LocalOnly => {
            let local_uid = st.user_id_in(&workspace_id.0);
            let trimmed_local_uid = local_uid.trim();
            if trimmed_local_uid.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::Unauthorized,
                    "Session tool requires an established daemon account",
                ));
            }
            UserId(trimmed_local_uid.to_string())
        }
    };
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(bound_uid),
    };
    let args_val = Value::Object(parsed.arguments);
    let out = execute_session_call_tool(SessionCallToolRequest {
        service: Arc::clone(&st.service),
        dispatcher: &st.mcp_dispatcher,
        caller: &caller,
        expected_machine_id: &st.machine_id,
        workspace_id: workspace_id.clone(),
        session_id: SessionId(trimmed_sid.to_string()),
        expected_turn_id: None,
        tool_name: &parsed.name,
        arguments: &args_val,
    })
    .await?;
    Ok(out.into_machine_rpc_result())
}
