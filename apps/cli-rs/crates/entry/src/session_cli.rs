use crate::ipc::{
    DaemonRunMetadata, query_live_daemon_machine_id, send_unix_http, send_unix_http_with_headers,
};
use crate::mcp_http::{McpRequestContext, encode_mcp_context_headers};
use crate::{
    daemon_control_port_err, extract_first_ndjson_response, ipc_json_err, unix_http_body,
    unix_http_status_checked,
};
use clap::Args;
use lody_app::{
    AppQuery, AppResponse, ApplicationService, ErrorCode, McpSessionArchiveScope,
    McpSessionListQuery, McpSessionReadOutcome, PortError, PortErrorKind, PortResult, SessionId,
    VerifiedPrincipal, WorkspaceId,
};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_generated_id(prefix: &str) -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let hi = RandomState::new().hash_one((std::process::id(), seq));
    let lo = RandomState::new().hash_one((seq, prefix));
    format!("{prefix}_{hi:012x}{lo:08x}")
}

#[derive(Args, Debug, Clone, PartialEq, Eq)]
pub struct SessionListArgs {
    #[arg(long, value_name = "ID")]
    pub workspace: Option<String>,
    #[arg(long)]
    pub archived: bool,
    #[arg(long)]
    pub all: bool,
    #[arg(long)]
    pub query: Option<String>,
    #[arg(long = "machine-id", value_name = "ID")]
    pub machine_id: Option<String>,
    #[arg(long = "agent-config-id", value_name = "ID")]
    pub agent_config_id: Option<String>,
    #[arg(long = "agent-role-id", value_name = "ID")]
    pub agent_role_id: Option<String>,
    #[arg(long, value_name = "COUNT")]
    pub limit: Option<usize>,
    #[arg(long)]
    pub offline: bool,
    #[arg(long)]
    pub json: bool,
}

#[derive(Args, Debug, Clone, PartialEq, Eq)]
pub struct SessionCreateArgs {
    #[arg(long, value_name = "ID")]
    pub workspace: Option<String>,
    #[arg(long, visible_alias = "agent-config", value_name = "ID")]
    pub agent: Option<String>,
    #[arg(long = "local-project", value_name = "ID|PATH")]
    pub local_project: Option<String>,
    #[arg(long)]
    pub worktree: bool,
    #[arg(long, value_name = "NAME")]
    pub branch: Option<String>,
    #[arg(long, value_name = "MODE")]
    pub mode: Option<String>,
    #[arg(long, value_name = "MODEL")]
    pub model: Option<String>,
    #[arg(long = "mcp-server-ids", value_name = "JSON")]
    pub mcp_server_ids: Option<String>,
    #[arg(long, value_name = "TITLE")]
    pub title: Option<String>,
    #[arg(long, value_name = "TEXT")]
    pub prompt: Option<String>,
    #[arg(value_name = "PROMPT")]
    pub prompt_arg: Option<String>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Args, Debug, Clone, PartialEq, Eq)]
pub struct SessionChatArgs {
    #[arg(long, value_name = "ID")]
    pub workspace: Option<String>,
    #[arg(long, value_name = "MODE")]
    pub mode: Option<String>,
    #[arg(long, value_name = "MODEL")]
    pub model: Option<String>,
    #[arg(long = "mcp-server-ids", value_name = "JSON")]
    pub mcp_server_ids: Option<String>,
    #[arg(long, value_name = "TEXT")]
    pub prompt: Option<String>,
    #[arg(value_name = "SESSION_ID")]
    pub session_id: String,
    #[arg(value_name = "PROMPT")]
    pub prompt_arg: Option<String>,
    #[arg(long)]
    pub json: bool,
}

#[derive(Args, Debug, Clone, PartialEq, Eq)]
pub struct SessionStatusArgs {
    #[arg(long, value_name = "ID")]
    pub workspace: Option<String>,
    #[arg(long)]
    pub offline: bool,
    #[arg(value_name = "SESSION_ID")]
    pub session_id: String,
    #[arg(long)]
    pub json: bool,
}

#[derive(Args, Debug, Clone, PartialEq, Eq)]
pub struct SessionStopArgs {
    #[arg(long, value_name = "ID")]
    pub workspace: Option<String>,
    #[arg(long = "turn-id", value_name = "TURN_ID")]
    pub turn_id: Option<String>,
    #[arg(value_name = "SESSION_ID")]
    pub session_id: String,
    #[arg(long)]
    pub json: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionListOutput<'a> {
    ok: bool,
    workspace_id: &'a str,
    sessions: &'a [Value],
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionCreateOutput<'a> {
    ok: bool,
    session_id: &'a str,
    workspace_id: &'a str,
    user_turn_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionChatOutput<'a> {
    ok: bool,
    session_id: &'a str,
    workspace_id: &'a str,
    user_turn_id: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionStopOutput<'a> {
    ok: bool,
    session_id: &'a str,
    workspace_id: &'a str,
    stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<&'a str>,
}

fn non_empty_trimmed(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn resolve_prompt(flag: Option<&str>, positional: Option<&str>) -> PortResult<String> {
    match (non_empty_trimmed(flag), non_empty_trimmed(positional)) {
        (Some(_), Some(_)) => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Pass either positional [prompt] or --prompt, not both.",
        )),
        (Some(p), None) | (None, Some(p)) => Ok(p),
        (None, None) => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Prompt is required; pass [prompt] or --prompt <text>.",
        )),
    }
}

fn parse_mcp_server_ids(raw: Option<&str>) -> PortResult<Option<Vec<String>>> {
    let Some(raw_str) = non_empty_trimmed(raw) else {
        return Ok(None);
    };
    let parsed: Value = serde_json::from_str(&raw_str).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "--mcp-server-ids must be a JSON array of strings",
        )
    })?;
    let Some(arr) = parsed.as_array() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "--mcp-server-ids must be a JSON array of strings",
        ));
    };
    let mut ids = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "--mcp-server-ids entries must be non-empty strings",
            ));
        };
        ids.push(s.to_string());
    }
    Ok(Some(ids))
}

pub(crate) fn validate_list_args(args: &SessionListArgs) -> PortResult<()> {
    if args.archived && args.all {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Pass either --archived or --all, not both.",
        ));
    }
    if args.limit == Some(0) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "--limit must be a positive integer",
        ));
    }
    Ok(())
}

pub(crate) fn validate_create_args(args: &SessionCreateArgs) -> PortResult<()> {
    drop(resolve_prompt(
        args.prompt.as_deref(),
        args.prompt_arg.as_deref(),
    )?);
    drop(parse_mcp_server_ids(args.mcp_server_ids.as_deref())?);
    Ok(())
}

pub(crate) fn validate_chat_args(args: &SessionChatArgs) -> PortResult<()> {
    if args.session_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "sessionId must not be empty",
        ));
    }
    drop(resolve_prompt(
        args.prompt.as_deref(),
        args.prompt_arg.as_deref(),
    )?);
    drop(parse_mcp_server_ids(args.mcp_server_ids.as_deref())?);
    Ok(())
}

pub(crate) fn validate_status_args(args: &SessionStatusArgs) -> PortResult<()> {
    if args.session_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "sessionId must not be empty",
        ));
    }
    Ok(())
}

pub(crate) fn validate_stop_args(args: &SessionStopArgs) -> PortResult<()> {
    if args.session_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "sessionId must not be empty",
        ));
    }
    Ok(())
}

fn live_mounted_workspaces(meta: &DaemonRunMetadata) -> Vec<String> {
    let Ok(body) = unix_http_status_checked(send_unix_http(
        Path::new(&meta.socket_path),
        "GET",
        "/state",
        meta.token.as_deref(),
        None,
    )) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return Vec::new();
    };
    parsed
        .get("mountedWorkspaces")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn resolve_live_default_workspace(meta: &DaemonRunMetadata, requested: Option<&str>) -> String {
    if let Some(ws) = non_empty_trimmed(requested) {
        return ws;
    }
    let mounted = live_mounted_workspaces(meta);
    if mounted.iter().any(|w| w == "local") {
        return "local".to_string();
    }
    mounted
        .into_iter()
        .next()
        .unwrap_or_else(|| "local".to_string())
}

fn candidate_live_workspaces(meta: &DaemonRunMetadata, requested: Option<&str>) -> Vec<String> {
    if let Some(ws) = non_empty_trimmed(requested) {
        return vec![ws];
    }
    let mut out = live_mounted_workspaces(meta);
    if !out.iter().any(|w| w == "local") {
        out.push("local".to_string());
    }
    out
}

fn resolve_offline_default_workspace(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    requested: Option<&str>,
) -> PortResult<WorkspaceId> {
    if let Some(ws) = non_empty_trimmed(requested) {
        return Ok(WorkspaceId(ws));
    }
    if let Ok((ws, _)) = crate::resolve_project_workspace(service, caller, None) {
        return Ok(ws);
    }
    Ok(WorkspaceId("local".to_string()))
}

fn call_live_mcp_tool(
    meta: &DaemonRunMetadata,
    workspace_id: &str,
    machine_id: &str,
    tool_name: &str,
    arguments: Value,
) -> PortResult<Value> {
    let ctx = McpRequestContext {
        session_id: SessionId("cli-session".to_string()),
        workspace_id: WorkspaceId(workspace_id.to_string()),
        machine_id: machine_id.to_string(),
        workdir: ".".to_string(),
        source_turn_id: None,
    };
    let headers = encode_mcp_context_headers(&ctx);
    let mut params = Map::new();
    params.insert("name".to_string(), Value::String(tool_name.to_string()));
    params.insert("arguments".to_string(), arguments);
    let mut rpc = Map::new();
    rpc.insert("jsonrpc".to_string(), Value::String("2.0".to_string()));
    rpc.insert("id".to_string(), Value::Number(1.into()));
    rpc.insert(
        "method".to_string(),
        Value::String("tools/call".to_string()),
    );
    rpc.insert("params".to_string(), Value::Object(params));

    let body = unix_http_status_checked(send_unix_http_with_headers(
        Path::new(&meta.control_socket_path),
        "POST",
        "/mcp-control",
        meta.token.as_deref(),
        &headers,
        Some(&Value::Object(rpc)),
    ))?;
    let reply: Value = serde_json::from_str(&body).map_err(ipc_json_err)?;
    if let Some(err_obj) = reply.get("error").filter(|v| !v.is_null()) {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("MCP request failed");
        let code = err_obj.pointer("/data/code").and_then(Value::as_str);
        return Err(daemon_control_port_err(code, msg));
    }
    let result = reply
        .get("result")
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing MCP tool result"))?;
    let is_error = result.get("isError").and_then(Value::as_bool) == Some(true);
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing MCP text payload"))?;
    let payload: Value = serde_json::from_str(text).map_err(ipc_json_err)?;
    if is_error {
        return Err(mcp_payload_error(&payload));
    }
    Ok(payload)
}

fn mcp_payload_error(payload: &Value) -> PortError {
    let err_obj = payload.get("error").unwrap_or(payload);
    let code = err_obj.get("code").and_then(Value::as_str);
    let message = err_obj
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("session request failed");
    let kind = match code {
        Some("SESSION_NOT_FOUND" | "NOT_FOUND") => PortErrorKind::NotFound,
        Some("FORBIDDEN" | "SESSION_PERMISSION_DENIED") => PortErrorKind::Forbidden,
        Some("CONFLICT" | "SESSION_ARCHIVED") => PortErrorKind::Conflict,
        Some("INVALID_INPUT" | "CURSOR_INVALID" | "SESSION_AMBIGUOUS") => {
            PortErrorKind::InvalidInput
        }
        Some("UNAVAILABLE") => PortErrorKind::Unavailable,
        Some("TIMEOUT") => PortErrorKind::Timeout,
        _ => PortErrorKind::Internal,
    };
    if kind == PortErrorKind::NotFound {
        return PortError::with_code(ErrorCode::SessionNotFound, message);
    }
    PortError::new(kind, message)
}

fn build_list_arguments(args: &SessionListArgs) -> Value {
    let mut map = Map::new();
    let archive = if args.archived {
        "archived"
    } else if args.all {
        "any"
    } else {
        "active"
    };
    map.insert("archive".to_string(), Value::String(archive.to_string()));
    if let Some(q) = non_empty_trimmed(args.query.as_deref()) {
        map.insert("query".to_string(), Value::String(q));
    }
    if let Some(mid) = non_empty_trimmed(args.machine_id.as_deref()) {
        map.insert("machineId".to_string(), Value::String(mid));
    }
    if let Some(cfg) = non_empty_trimmed(args.agent_config_id.as_deref()) {
        map.insert("agentConfigId".to_string(), Value::String(cfg));
    }
    if let Some(role) = non_empty_trimmed(args.agent_role_id.as_deref()) {
        map.insert("agentRoleId".to_string(), Value::String(role));
    }
    if let Some(limit) = args.limit {
        map.insert("limit".to_string(), Value::Number((limit as u64).into()));
    }
    Value::Object(map)
}

fn build_list_query(args: &SessionListArgs) -> McpSessionListQuery {
    let archive = if args.archived {
        Some(McpSessionArchiveScope::Archived)
    } else if args.all {
        Some(McpSessionArchiveScope::Any)
    } else {
        Some(McpSessionArchiveScope::Active)
    };
    McpSessionListQuery {
        query: non_empty_trimmed(args.query.as_deref()),
        machine_id: non_empty_trimmed(args.machine_id.as_deref()),
        agent_config_id: non_empty_trimmed(args.agent_config_id.as_deref()),
        agent_role_id: non_empty_trimmed(args.agent_role_id.as_deref()),
        archive,
        created_by: None,
        opened_by: None,
        parent_conversation: None,
        parent: None,
        execution_state: None,
        execution_context: None,
        pull_request: None,
        updated_after: None,
        limit: args.limit,
        cursor: None,
    }
}

fn format_list_output(workspace_id: &str, payload: &Value, json_mode: bool) -> PortResult<String> {
    let items = payload
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let next_cursor = payload.get("nextCursor").and_then(Value::as_str);
    if json_mode {
        return serde_json::to_string_pretty(&SessionListOutput {
            ok: true,
            workspace_id,
            sessions: items,
            next_cursor,
        })
        .map_err(ipc_json_err);
    }
    if items.is_empty() {
        return Ok("No sessions found.".to_string());
    }
    let mut lines = Vec::with_capacity(items.len() + 1);
    lines.push("ID\tEXECUTION\tSTATE\tTITLE".to_string());
    for item in items {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("-");
        let exec_state = item
            .get("executionState")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let archived = item.get("archived").and_then(Value::as_bool) == Some(true);
        let state = if archived { "archived" } else { "active" };
        let title = item.get("title").and_then(Value::as_str).unwrap_or("");
        lines.push(format!("{id}\t{exec_state}\t{state}\t{title}"));
    }
    Ok(lines.join("\n"))
}

fn build_acp_session_config(
    prompt: &str,
    cli_type: Option<&str>,
    mode: Option<&str>,
    model: Option<&str>,
    mcp_server_ids: Option<Vec<String>>,
) -> Value {
    let mut cfg = Map::new();
    cfg.insert("prompt".to_string(), Value::String(prompt.to_string()));
    if let Some(cli) = non_empty_trimmed(cli_type) {
        cfg.insert("cliType".to_string(), Value::String(cli));
    }
    if let Some(m) = non_empty_trimmed(mode) {
        cfg.insert("modeId".to_string(), Value::String(m));
    }
    if let Some(m) = non_empty_trimmed(model) {
        cfg.insert("modelId".to_string(), Value::String(m));
    }
    if let Some(ids) = mcp_server_ids {
        cfg.insert(
            "mcpServerIds".to_string(),
            Value::Array(ids.into_iter().map(Value::String).collect()),
        );
    }
    Value::Object(cfg)
}

fn resolve_live_local_project_id(
    meta: &DaemonRunMetadata,
    workspace_id: &str,
    selector: &str,
) -> String {
    let mut list_req = Map::new();
    list_req.insert(
        "type".to_string(),
        Value::String("local-project/list".to_string()),
    );
    list_req.insert(
        "workspaceId".to_string(),
        Value::String(workspace_id.to_string()),
    );
    let Ok(body) = unix_http_status_checked(send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/project-control",
        meta.token.as_deref(),
        Some(&Value::Object(list_req)),
    )) else {
        return selector.to_string();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&body) else {
        return selector.to_string();
    };
    let Some(workspaces) = parsed
        .pointer("/result/workspaces")
        .and_then(Value::as_array)
    else {
        return selector.to_string();
    };
    for ws in workspaces {
        let Some(projects) = ws.get("projects").and_then(Value::as_array) else {
            continue;
        };
        for proj in projects {
            let pid = proj.get("localProjectId").and_then(Value::as_str);
            let name = proj.get("name").and_then(Value::as_str);
            let root = proj.get("rootPath").and_then(Value::as_str);
            if (pid == Some(selector) || name == Some(selector) || root == Some(selector))
                && let Some(found_id) = pid
            {
                return found_id.to_string();
            }
        }
    }
    selector.to_string()
}

fn find_live_session_workspace(
    meta: &DaemonRunMetadata,
    machine_id: &str,
    requested_workspace: Option<&str>,
    session_id: &str,
) -> Option<(String, Option<Value>)> {
    for ws in candidate_live_workspaces(meta, requested_workspace) {
        let mut args = Map::new();
        args.insert(
            "sessionIds".to_string(),
            Value::Array(vec![Value::String(session_id.to_string())]),
        );
        if let Ok(payload) = call_live_mcp_tool(
            meta,
            &ws,
            machine_id,
            "lody_session_status_many",
            Value::Object(args),
        ) && let Some(item) = payload
            .get("items")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            && item.get("ok").and_then(Value::as_bool) == Some(true)
        {
            return Some((ws, item.get("value").cloned()));
        }
    }
    None
}

fn format_status_output(
    workspace_id: &str,
    session_id: &str,
    status_obj: &Value,
    json_mode: bool,
) -> PortResult<String> {
    let mut obj = status_obj.as_object().cloned().unwrap_or_default();
    let summary = obj.get("summary");
    let execution = obj.get("execution");

    let sid = obj
        .get("sessionId")
        .or_else(|| obj.get("id"))
        .or_else(|| summary.and_then(|s| s.get("id")))
        .and_then(Value::as_str)
        .unwrap_or(session_id)
        .to_string();
    let exec_state = obj
        .get("executionState")
        .or_else(|| execution.and_then(|e| e.get("executionState")))
        .or_else(|| obj.get("state"))
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let phase = obj
        .get("phase")
        .or_else(|| execution.and_then(|e| e.get("phase")))
        .or_else(|| obj.get("state"))
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let archived = obj
        .get("archived")
        .or_else(|| summary.and_then(|s| s.get("archived")))
        .and_then(Value::as_bool)
        == Some(true);
    let machine = obj
        .get("machineId")
        .or_else(|| summary.and_then(|s| s.get("machineId")))
        .and_then(Value::as_str)
        .unwrap_or("-")
        .to_string();
    let active_turn = obj
        .get("activeTurnId")
        .or_else(|| execution.and_then(|e| e.get("activeTurnId")))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);

    obj.insert("ok".to_string(), Value::Bool(true));
    obj.insert(
        "workspaceId".to_string(),
        Value::String(workspace_id.to_string()),
    );
    obj.insert("sessionId".to_string(), Value::String(sid.clone()));
    obj.insert(
        "executionState".to_string(),
        Value::String(exec_state.clone()),
    );
    obj.insert("phase".to_string(), Value::String(phase.clone()));
    obj.insert("archived".to_string(), Value::Bool(archived));
    if machine != "-" && !obj.contains_key("machineId") {
        obj.insert("machineId".to_string(), Value::String(machine.clone()));
    }
    if let Some(ref tid) = active_turn
        && !obj.contains_key("activeTurnId")
    {
        obj.insert("activeTurnId".to_string(), Value::String(tid.clone()));
    }

    if json_mode {
        return serde_json::to_string_pretty(&Value::Object(obj)).map_err(ipc_json_err);
    }
    let active_turn_display = active_turn.as_deref().unwrap_or("-");
    Ok([
        format!("id: {sid}"),
        format!("workspace: {workspace_id}"),
        format!("machine: {machine}"),
        format!("executionState: {exec_state}"),
        format!("phase: {phase}"),
        format!("archived: {}", if archived { "yes" } else { "no" }),
        format!("activeTurn: {active_turn_display}"),
    ]
    .join("\n"))
}

pub(crate) fn execute_live_list(
    meta: &DaemonRunMetadata,
    args: &SessionListArgs,
) -> PortResult<String> {
    validate_list_args(args)?;
    let workspace_id = resolve_live_default_workspace(meta, args.workspace.as_deref());
    let machine_id = query_live_daemon_machine_id(meta).unwrap_or_else(|| "local".to_string());
    let payload = call_live_mcp_tool(
        meta,
        &workspace_id,
        &machine_id,
        "lody_session_list",
        build_list_arguments(args),
    )?;
    format_list_output(&workspace_id, &payload, args.json)
}

pub(crate) fn execute_offline_list(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    args: &SessionListArgs,
) -> PortResult<String> {
    validate_list_args(args)?;
    let workspace_id =
        resolve_offline_default_workspace(service, caller, args.workspace.as_deref())?;
    let resp = service.query(
        caller,
        AppQuery::McpListSessions {
            workspace_id: workspace_id.clone(),
            params: build_list_query(args),
        },
    )?;
    match resp {
        AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload }) => {
            format_list_output(&workspace_id.0, &payload, args.json)
        }
        AppResponse::McpSessionRead(McpSessionReadOutcome::Error { error }) => {
            Err(PortError::new(PortErrorKind::InvalidInput, error.message))
        }
        _ => Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected session list response",
        )),
    }
}

pub(crate) fn execute_live_create(
    meta: &DaemonRunMetadata,
    args: &SessionCreateArgs,
) -> PortResult<String> {
    validate_create_args(args)?;
    let prompt = resolve_prompt(args.prompt.as_deref(), args.prompt_arg.as_deref())?;
    let mcp_server_ids = parse_mcp_server_ids(args.mcp_server_ids.as_deref())?;
    let workspace_id = resolve_live_default_workspace(meta, args.workspace.as_deref());
    let session_id = next_generated_id("sess");
    let user_turn_id = next_generated_id("turn");

    let acp_cfg = build_acp_session_config(
        &prompt,
        args.agent.as_deref(),
        args.mode.as_deref(),
        args.model.as_deref(),
        mcp_server_ids,
    );
    let mut req = Map::new();
    req.insert(
        "type".to_string(),
        Value::String("session/create".to_string()),
    );
    req.insert(
        "workspaceId".to_string(),
        Value::String(workspace_id.clone()),
    );
    req.insert("sessionId".to_string(), Value::String(session_id.clone()));
    req.insert(
        "userTurnId".to_string(),
        Value::String(user_turn_id.clone()),
    );
    req.insert("acpSessionConfig".to_string(), acp_cfg);
    if let Some(title) = non_empty_trimmed(args.title.as_deref()) {
        req.insert("title".to_string(), Value::String(title));
    }

    let local_project_id = non_empty_trimmed(args.local_project.as_deref())
        .map(|sel| resolve_live_local_project_id(meta, &workspace_id, &sel));
    let branch = non_empty_trimmed(args.branch.as_deref());
    if local_project_id.is_some() || branch.is_some() || args.worktree {
        let mut proj = Map::new();
        if let Some(pid) = local_project_id {
            proj.insert("localProjectId".to_string(), Value::String(pid));
        }
        if let Some(b) = branch {
            proj.insert("branch".to_string(), Value::String(b));
        }
        if args.worktree {
            proj.insert("useWorktree".to_string(), Value::Bool(true));
        }
        req.insert("project".to_string(), Value::Object(proj));
    }

    let body = unix_http_body(send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/session-control",
        meta.token.as_deref(),
        Some(&Value::Object(req)),
    ))?;
    drop(extract_first_ndjson_response(&body)?);

    if args.json {
        serde_json::to_string_pretty(&SessionCreateOutput {
            ok: true,
            session_id: &session_id,
            workspace_id: &workspace_id,
            user_turn_id: &user_turn_id,
        })
        .map_err(ipc_json_err)
    } else {
        Ok(session_id)
    }
}

pub(crate) fn execute_live_chat(
    meta: &DaemonRunMetadata,
    args: &SessionChatArgs,
) -> PortResult<String> {
    validate_chat_args(args)?;
    let prompt = resolve_prompt(args.prompt.as_deref(), args.prompt_arg.as_deref())?;
    let mcp_server_ids = parse_mcp_server_ids(args.mcp_server_ids.as_deref())?;
    let machine_id = query_live_daemon_machine_id(meta).unwrap_or_else(|| "local".to_string());
    let workspace_id = if args.workspace.is_some() {
        resolve_live_default_workspace(meta, args.workspace.as_deref())
    } else if let Some((ws, _)) =
        find_live_session_workspace(meta, &machine_id, None, &args.session_id)
    {
        ws
    } else {
        resolve_live_default_workspace(meta, None)
    };
    let user_turn_id = next_generated_id("turn");

    let acp_cfg = build_acp_session_config(
        &prompt,
        None,
        args.mode.as_deref(),
        args.model.as_deref(),
        mcp_server_ids,
    );
    let mut req = Map::new();
    req.insert(
        "type".to_string(),
        Value::String("session/chat".to_string()),
    );
    req.insert(
        "workspaceId".to_string(),
        Value::String(workspace_id.clone()),
    );
    req.insert(
        "sessionId".to_string(),
        Value::String(args.session_id.clone()),
    );
    req.insert(
        "userTurnId".to_string(),
        Value::String(user_turn_id.clone()),
    );
    req.insert("acpSessionConfig".to_string(), acp_cfg);

    let body = unix_http_body(send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/session-control",
        meta.token.as_deref(),
        Some(&Value::Object(req)),
    ))?;
    drop(extract_first_ndjson_response(&body)?);

    if args.json {
        serde_json::to_string_pretty(&SessionChatOutput {
            ok: true,
            session_id: &args.session_id,
            workspace_id: &workspace_id,
            user_turn_id: &user_turn_id,
        })
        .map_err(ipc_json_err)
    } else {
        Ok(format!(
            "Sent turn {user_turn_id} to session {}",
            args.session_id
        ))
    }
}

pub(crate) fn execute_live_status(
    meta: &DaemonRunMetadata,
    args: &SessionStatusArgs,
) -> PortResult<String> {
    validate_status_args(args)?;
    let machine_id = query_live_daemon_machine_id(meta).unwrap_or_else(|| "local".to_string());
    if let Some((ws, Some(status_val))) = find_live_session_workspace(
        meta,
        &machine_id,
        args.workspace.as_deref(),
        &args.session_id,
    ) {
        return format_status_output(&ws, &args.session_id, &status_val, args.json);
    }

    let workspace_id = resolve_live_default_workspace(meta, args.workspace.as_deref());
    let mut status_args = Map::new();
    status_args.insert(
        "sessionIds".to_string(),
        Value::Array(vec![Value::String(args.session_id.clone())]),
    );
    match call_live_mcp_tool(
        meta,
        &workspace_id,
        &machine_id,
        "lody_session_status_many",
        Value::Object(status_args),
    ) {
        Ok(payload) => {
            if let Some(item) = payload
                .get("items")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
            {
                if item.get("ok").and_then(Value::as_bool) == Some(true)
                    && let Some(val) = item.get("value")
                {
                    return format_status_output(&workspace_id, &args.session_id, val, args.json);
                }
                return Err(mcp_payload_error(item));
            }
            Err(PortError::with_code(
                ErrorCode::SessionNotFound,
                format!("session '{}' not found", args.session_id),
            ))
        }
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            // Fallback for connected-mode daemons where /mcp-control rejects synthetic session scopes.
            let mut params = Map::new();
            params.insert(
                "sessionId".to_string(),
                Value::String(args.session_id.clone()),
            );
            params.insert("includeActivity".to_string(), Value::Bool(true));
            let mut rpc = Map::new();
            rpc.insert("machineId".to_string(), Value::String(machine_id));
            rpc.insert(
                "workspaceId".to_string(),
                Value::String(workspace_id.clone()),
            );
            rpc.insert(
                "method".to_string(),
                Value::String("session/live-status".to_string()),
            );
            rpc.insert("params".to_string(), Value::Object(params));
            let body = unix_http_status_checked(send_unix_http(
                Path::new(&meta.control_socket_path),
                "POST",
                "/machine-rpc",
                meta.token.as_deref(),
                Some(&Value::Object(rpc)),
            ))?;
            let reply: Value = serde_json::from_str(&body).map_err(ipc_json_err)?;
            let result = reply.get("result").unwrap_or(&reply);
            if result.get("success").and_then(Value::as_bool) == Some(false) {
                let msg = result
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("session status failed");
                return Err(PortError::new(PortErrorKind::NotFound, msg));
            }
            format_status_output(&workspace_id, &args.session_id, result, args.json)
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn execute_offline_status(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    args: &SessionStatusArgs,
) -> PortResult<String> {
    validate_status_args(args)?;
    let mut candidate_workspaces = Vec::new();
    if let Some(ws) = non_empty_trimmed(args.workspace.as_deref()) {
        candidate_workspaces.push(WorkspaceId(ws));
    } else {
        if let Ok(AppResponse::AttachedWorkspacesListed { workspaces }) =
            service.query(caller, AppQuery::ListAttachedWorkspaces)
        {
            for ws in workspaces {
                if !candidate_workspaces.contains(&ws.workspace_id) {
                    candidate_workspaces.push(ws.workspace_id);
                }
            }
        }
        if let Ok(default_ws) = resolve_offline_default_workspace(service, caller, None)
            && !candidate_workspaces.contains(&default_ws)
        {
            candidate_workspaces.push(default_ws);
        }
        let local_ws = WorkspaceId("local".to_string());
        if !candidate_workspaces.contains(&local_ws) {
            candidate_workspaces.push(local_ws);
        }
    }

    let mut last_err: Option<PortError> = None;
    for ws in candidate_workspaces {
        let resp = service.query(
            caller,
            AppQuery::McpGetSessionStatuses {
                workspace_id: ws.clone(),
                session_ids: vec![args.session_id.clone()],
            },
        )?;
        match resp {
            AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload }) => {
                if let Some(item) = payload
                    .get("items")
                    .and_then(Value::as_array)
                    .and_then(|arr| arr.first())
                {
                    if item.get("ok").and_then(Value::as_bool) == Some(true)
                        && let Some(val) = item.get("value")
                    {
                        return format_status_output(&ws.0, &args.session_id, val, args.json);
                    }
                    last_err = Some(mcp_payload_error(item));
                }
            }
            AppResponse::McpSessionRead(McpSessionReadOutcome::Error { error }) => {
                last_err = Some(PortError::new(PortErrorKind::NotFound, error.message));
            }
            _ => {}
        }
    }
    Err(last_err.unwrap_or_else(|| {
        PortError::with_code(
            ErrorCode::SessionNotFound,
            format!("session '{}' not found", args.session_id),
        )
    }))
}

pub(crate) fn execute_live_stop(
    meta: &DaemonRunMetadata,
    args: &SessionStopArgs,
) -> PortResult<String> {
    validate_stop_args(args)?;
    let machine_id = query_live_daemon_machine_id(meta).unwrap_or_else(|| "local".to_string());
    let workspace_id = if args.workspace.is_some() {
        resolve_live_default_workspace(meta, args.workspace.as_deref())
    } else if let Some((ws, _)) =
        find_live_session_workspace(meta, &machine_id, None, &args.session_id)
    {
        ws
    } else {
        resolve_live_default_workspace(meta, None)
    };

    let mut req = Map::new();
    req.insert(
        "type".to_string(),
        Value::String("session/cancel".to_string()),
    );
    req.insert(
        "workspaceId".to_string(),
        Value::String(workspace_id.clone()),
    );
    req.insert(
        "sessionId".to_string(),
        Value::String(args.session_id.clone()),
    );
    if let Some(turn_id) = non_empty_trimmed(args.turn_id.as_deref()) {
        req.insert("turnId".to_string(), Value::String(turn_id));
    }

    let body = unix_http_body(send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/session-control",
        meta.token.as_deref(),
        Some(&Value::Object(req)),
    ))?;
    let resp_json = extract_first_ndjson_response(&body)?;
    let resp_val: Value = serde_json::from_str(&resp_json).map_err(ipc_json_err)?;
    if resp_val.get("success").and_then(Value::as_bool) == Some(false) {
        let msg = resp_val
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("session stop failed");
        return Err(PortError::new(PortErrorKind::Conflict, msg));
    }

    if args.json {
        serde_json::to_string_pretty(&SessionStopOutput {
            ok: true,
            session_id: &args.session_id,
            workspace_id: &workspace_id,
            stopped: true,
            turn_id: args.turn_id.as_deref(),
        })
        .map_err(ipc_json_err)
    } else {
        Ok(format!("Stopped session {}", args.session_id))
    }
}

pub(crate) fn daemon_required_error(action: &str) -> PortError {
    PortError::new(
        PortErrorKind::Unavailable,
        format!(
            "Lody daemon is not running; start it with `lody daemon start` before running `lody session {action}`."
        ),
    )
}
