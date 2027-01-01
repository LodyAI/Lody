use crate::ipc::{DaemonRunMetadata, ServerState, session_control_ok, session_control_port_err};
use crate::{
    extract_first_ndjson_response, ipc_json_err, send_unix_http, unix_http_body,
    unix_http_status_checked,
};
use axum::http::HeaderMap;
use axum::response::Response;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use clap::Args;
use lody_app::history_query::{
    CliHistoryWindow, HistoryCursorV1, check_cli_history_page, check_cli_history_size,
};
use lody_app::{
    AppQuery, AppResponse, ApplicationService, ErrorCode, HistoryBlock, HistoryTurnRecord,
    McpSessionArchiveScope, McpSessionListQuery, McpSessionReadOutcome, McpSessionStatusesPayload,
    McpStructuredError, PortError, PortErrorKind, PortResult, SessionId, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::path::Path;
use std::sync::Arc;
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
#[command(after_help = "\
Examples:
  Local project mode (--local-project <id|name|path>):
    # Run directly in the local directory (omit --branch to keep current checkout)
    lody session create --local-project . \"Inspect build errors\"

    # Run in an isolated git worktree from current/default branch (auto-creates session/<id>)
    lody session create --local-project . --worktree \"Refactor parser\"

    # Run in an isolated git worktree with an explicit new branch name from an existing base
    lody session create --local-project . --worktree --branch main --new-branch feat/parser \"Refactor parser\"")]
pub struct SessionCreateArgs {
    #[arg(long, value_name = "ID")]
    pub workspace: Option<String>,
    #[arg(long, visible_alias = "agent-config", value_name = "ID")]
    pub agent: Option<String>,
    /// Local project id, name, or root path.
    #[arg(long = "local-project", value_name = "ID|PATH")]
    pub local_project: Option<String>,
    /// Create an isolated git worktree (requires --local-project).
    #[arg(long)]
    pub worktree: bool,
    /// Existing base branch to start from (must exist in git; omit to use the current/default branch and auto-create session/<id>).
    #[arg(long, value_name = "NAME")]
    pub branch: Option<String>,
    /// Create a new git branch with this exact name from --branch (or current/default branch).
    #[arg(long = "new-branch", value_name = "NAME")]
    pub new_branch: Option<String>,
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

#[derive(clap::ValueEnum, Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryMode {
    Queue,
    Interrupt,
    Steer,
}

#[derive(Args, Debug, Clone, PartialEq, Eq)]
pub struct SessionChatArgs {
    /// Queue normally, steer the active turn, or interrupt the observed turn after accepting this input.
    #[arg(long, value_enum, default_value = "queue")]
    pub delivery_mode: DeliveryMode,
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
    /// Read the prompt from a UTF-8 file, or from standard input with "-".
    #[arg(long, value_name = "PATH", conflicts_with_all = ["prompt", "prompt_arg"])]
    pub prompt_file: Option<String>,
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

#[derive(Args, Debug, Clone, PartialEq, Eq)]
pub struct SessionHistoryArgs {
    #[arg(long, value_name = "ID")]
    pub workspace: Option<String>,
    /// Latest visible entries (default: 50).
    #[arg(long, value_name = "COUNT", conflicts_with = "all")]
    pub limit: Option<usize>,
    /// Resume before the oldest entry in the previous JSON page.
    #[arg(long, value_name = "CURSOR", conflicts_with = "all")]
    pub cursor: Option<String>,
    /// Include all visible transcript entries.
    #[arg(long, conflicts_with = "limit")]
    pub all: bool,
    #[arg(long)]
    pub offline: bool,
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
    delivery: &'static str,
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
    let has_local_project = non_empty_trimmed(args.local_project.as_deref()).is_some();
    drop(lody_ports::validate_local_session_branch_flags(
        has_local_project,
        args.worktree,
        args.branch.as_deref(),
        args.new_branch.as_deref(),
    )?);
    Ok(())
}

pub(crate) fn validate_session_id(session_id: &str) -> PortResult<()> {
    if session_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "sessionId must not be empty",
        ));
    }
    Ok(())
}

pub(crate) fn validate_chat_args(args: &SessionChatArgs) -> PortResult<()> {
    validate_session_id(&args.session_id)?;
    if args.prompt_file.is_none() {
        drop(resolve_prompt(
            args.prompt.as_deref(),
            args.prompt_arg.as_deref(),
        )?);
    }
    drop(parse_mcp_server_ids(args.mcp_server_ids.as_deref())?);
    Ok(())
}

pub(crate) fn validate_history_args(args: &SessionHistoryArgs) -> PortResult<CliHistoryWindow> {
    validate_session_id(&args.session_id)?;
    CliHistoryWindow::from_options(args.all, args.limit, args.cursor.clone())
}

fn ipc_history_window(payload: &Value) -> PortResult<CliHistoryWindow> {
    #[derive(Deserialize)]
    struct Options {
        #[serde(default)]
        all: bool,
        limit: Option<usize>,
        cursor: Option<String>,
    }
    let options = Options::deserialize(payload)
        .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "Invalid history window"))?;
    CliHistoryWindow::from_options(options.all, options.limit, options.cursor)
}

fn post_session_control(meta: &DaemonRunMetadata, req: &Value) -> PortResult<Value> {
    let body = unix_http_body(send_unix_http(
        Path::new(&meta.control_socket_path),
        "POST",
        "/session-control",
        meta.token.as_deref(),
        Some(req),
    ))?;
    let resp_json = extract_first_ndjson_response(&body)?;
    serde_json::from_str(&resp_json).map_err(ipc_json_err)
}

fn resolve_live_workspace(meta: &DaemonRunMetadata, requested: Option<&str>) -> PortResult<String> {
    let mut req = Map::new();
    req.insert(
        "type".to_string(),
        Value::String("session/resolve-workspace".to_string()),
    );
    if let Some(ws) = non_empty_trimmed(requested) {
        req.insert("workspaceId".to_string(), Value::String(ws));
    }
    let resp = post_session_control(meta, &Value::Object(req))?;
    resp.get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "missing workspaceId in session/resolve-workspace response",
            )
        })
}

fn local_host_caller(st: &ServerState, workspace_id: Option<&str>) -> VerifiedPrincipal {
    let local_uid = st.user_id_in(workspace_id.unwrap_or_default());
    VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: (!local_uid.trim().is_empty()).then_some(UserId(local_uid)),
    }
}

fn resolve_cli_workspace(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    requested: Option<&str>,
    allow_local_fallback_when_disconnected: bool,
) -> PortResult<WorkspaceId> {
    if let Some(ws) = non_empty_trimmed(requested) {
        let (resolved, _) =
            crate::resolve_project_workspace(service, caller, Some(WorkspaceId(ws)))?;
        return Ok(resolved);
    }
    match crate::resolve_project_workspace(service, caller, None) {
        Ok((ws, _)) => Ok(ws),
        Err(err) if err.kind == PortErrorKind::InvalidInput => Err(err),
        Err(err) => {
            if allow_local_fallback_when_disconnected
                && let Ok(AppResponse::DaemonStatus(view)) =
                    service.query(caller, AppQuery::DaemonStatus)
                && !view.connected
            {
                return Ok(WorkspaceId("local".to_string()));
            }
            Err(err)
        }
    }
}

// An explicit local selector can resolve to a mounted local workspace or the
// legacy store. Apply the same scope to candidates and older daemon replies.
fn matches_session_workspace(requested: Option<&str>, actual: &str) -> bool {
    match requested.map(str::trim).filter(|id| !id.is_empty()) {
        Some("local") => actual == "local" || lody_ports::is_local_workspace_id(actual),
        Some(id) => id == actual,
        None => true,
    }
}

fn candidate_cli_workspaces(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    requested: Option<&str>,
) -> PortResult<Vec<WorkspaceId>> {
    if let Some(ws) = non_empty_trimmed(requested) {
        let resolved = resolve_cli_workspace(service, caller, Some(&ws), false)?;
        return Ok(vec![resolved]);
    }
    let mut candidates = Vec::new();
    if let Ok(default_ws) = resolve_cli_workspace(service, caller, None, true) {
        candidates.push(default_ws);
    }
    if let Ok(AppResponse::AttachedWorkspacesListed { workspaces }) =
        service.query(caller, AppQuery::ListAttachedWorkspaces)
    {
        for ws in workspaces {
            if !candidates.contains(&ws.workspace_id) {
                candidates.push(ws.workspace_id);
            }
        }
    }
    candidates.retain(|ws| ws.0 != "local");
    candidates.push(WorkspaceId("local".to_string()));
    Ok(candidates)
}

fn mcp_structured_error_to_port_error(err: &McpStructuredError) -> PortError {
    let kind = match err.code.as_str() {
        "SESSION_NOT_FOUND" | "NOT_FOUND" | "TURN_NOT_FOUND" => {
            return PortError::with_code(ErrorCode::SessionNotFound, err.message.clone());
        }
        "FORBIDDEN"
        | "SESSION_PERMISSION_DENIED"
        | "SESSION_HISTORY_DENIED"
        | "SESSION_MANAGEMENT_DENIED" => PortErrorKind::Forbidden,
        "CONFLICT" | "SESSION_ARCHIVED" => PortErrorKind::Conflict,
        "INVALID_INPUT" | "CURSOR_INVALID" | "SESSION_AMBIGUOUS" | "SESSION_ID_AMBIGUOUS" => {
            PortErrorKind::InvalidInput
        }
        "UNAVAILABLE" | "SYNC_UNAVAILABLE" => PortErrorKind::Unavailable,
        "TIMEOUT" => PortErrorKind::Timeout,
        _ => PortErrorKind::Internal,
    };
    PortError::new(kind, err.message.clone())
}

#[derive(Clone)]
enum SessionRead {
    Status,
    History { window: CliHistoryWindow },
}

fn single_session_status(payload: Value, session_id: &str) -> PortResult<Value> {
    let McpSessionStatusesPayload { items } =
        serde_json::from_value(payload).map_err(ipc_json_err)?;
    let Ok([item]) = <[_; 1]>::try_from(items) else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Expected one session status",
        ));
    };
    if let Some(error) = item.error {
        return Err(mcp_structured_error_to_port_error(&error));
    }
    if item.session_id != session_id {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Use the full session ID to target an existing session.",
        ));
    }
    item.value
        .filter(|v| item.ok && v.is_object())
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "Missing session status"))
}

// Both live and offline reads use the same search. Bind the account for each
// candidate, and only a definitive miss may move the read to another workspace.
fn read_session(
    service: &dyn ApplicationService,
    caller_for: impl Fn(Option<&str>) -> VerifiedPrincipal,
    requested: Option<&str>,
    session_id: &str,
    read: SessionRead,
) -> PortResult<(WorkspaceId, Value)> {
    let caller = caller_for(requested);
    let candidates = candidate_cli_workspaces(service, &caller, requested)?;
    let mut last_err = None;
    for ws in candidates {
        let query = match &read {
            SessionRead::Status => AppQuery::McpGetSessionStatuses {
                workspace_id: ws.clone(),
                session_ids: vec![session_id.to_owned()],
            },
            SessionRead::History { window } => AppQuery::CliSessionHistory {
                workspace_id: ws.clone(),
                session_id: SessionId(session_id.to_owned()),
                window: window.clone(),
            },
        };
        let result = match service.query(&caller_for(Some(&ws.0)), query) {
            Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload })) => match &read
            {
                SessionRead::Status => single_session_status(payload, session_id),
                SessionRead::History { .. } => Ok(payload),
            },
            Ok(AppResponse::McpSessionRead(McpSessionReadOutcome::Error { error })) => {
                Err(mcp_structured_error_to_port_error(&error))
            }
            Ok(_) => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    "Unexpected session read response",
                ));
            }
            Err(err) => Err(err),
        };
        match result {
            Ok(value) => return Ok((ws, value)),
            Err(err) if err.kind == PortErrorKind::NotFound => last_err = Some(err),
            Err(err) => return Err(err),
        }
    }

    // Older unscoped local sessions live only in the legacy turn store.
    if let SessionRead::History { window } = read
        && non_empty_trimmed(requested).is_none()
        && let Ok(AppResponse::SessionHistory { turns }) = service.query(
            &caller,
            AppQuery::GetSessionHistory {
                workspace_id: WorkspaceId("*".to_string()),
                session_id: SessionId(session_id.to_string()),
            },
        )
        && !turns.is_empty()
    {
        let payload = legacy_cli_history(session_id, &turns, window)?;
        return Ok((WorkspaceId(String::new()), payload));
    }

    Err(last_err.unwrap_or_else(|| {
        PortError::with_code(
            ErrorCode::SessionNotFound,
            format!("session '{session_id}' not found"),
        )
    }))
}

// Legacy records pair the user and assistant. Count raw positions as in
// format_history_json, and copy only selected visible text into the response.
fn legacy_cli_history(
    session_id: &str,
    turns: &[HistoryTurnRecord],
    window: CliHistoryWindow,
) -> PortResult<Value> {
    #[derive(Serialize)]
    struct Row<'a> {
        index: usize,
        id: String,
        role: &'static str,
        text: &'a str,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Page<'a> {
        session_id: &'a str,
        items: Vec<Row<'a>>,
        total: usize,
        has_more: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        next_cursor: Option<String>,
    }

    let (limit, before) = match window {
        CliHistoryWindow::All => (usize::MAX, None),
        CliHistoryWindow::Latest { limit, cursor } => {
            let before = cursor
                .map(|raw| {
                    URL_SAFE_NO_PAD
                        .decode(raw)
                        .ok()
                        .and_then(|bytes| serde_json::from_slice::<HistoryCursorV1>(&bytes).ok())
                        .and_then(|cur| cur.position(session_id, false))
                        .ok_or_else(|| {
                            PortError::new(PortErrorKind::InvalidInput, "Invalid history cursor")
                        })
                })
                .transpose()?;
            (limit.get(), before)
        }
    };
    let mut has_more = false;
    let mut visible = std::collections::VecDeque::new();
    let mut total = 0usize;
    let mut next_index = 0usize;
    for turn in turns {
        let answer = turn
            .assistant_blocks
            .iter()
            .rev()
            .find_map(|block| match block {
                HistoryBlock::Text { text } if !text.trim().is_empty() => Some(text.trim()),
                _ => None,
            });
        let has_answer_row = !turn.assistant_blocks.is_empty()
            || matches!(turn.outcome, Some(lody_app::TurnTerminalOutcome::Finished));
        for (assistant, text) in [(false, Some(turn.user_prompt.trim())), (true, answer)] {
            if assistant && !has_answer_row {
                continue;
            }
            let index = next_index;
            next_index += 1;
            let Some(text) = text.filter(|s| !s.is_empty()) else {
                continue;
            };
            total += 1;
            if before.is_some_and(|end| index >= end) {
                continue;
            }
            if visible.len() == limit {
                has_more = true;
                visible.pop_front();
            }
            visible.push_back((index, assistant, turn, text));
        }
    }
    let mut items = Vec::new();
    let mut text_bytes = 0usize;
    for (index, assistant, turn, text) in visible {
        text_bytes = text_bytes.saturating_add(text.len());
        check_cli_history_size(text_bytes)?;
        let (role, id) = if assistant {
            ("assistant", format!("assistant:{}", turn.turn_id.0))
        } else {
            ("user", turn.turn_id.0.clone())
        };
        items.push(Row {
            index,
            id,
            role,
            text,
        });
    }
    let next_cursor = if let Some(oldest) = items.first().filter(|_| has_more) {
        let cursor = HistoryCursorV1 {
            v: 1,
            session_id: session_id.to_owned(),
            before_index: Some(oldest.index),
            from_index: None,
        };
        Some(URL_SAFE_NO_PAD.encode(serde_json::to_vec(&cursor).map_err(ipc_json_err)?))
    } else {
        None
    };
    let page = serde_json::to_value(Page {
        session_id,
        items,
        total,
        has_more,
        next_cursor,
    })
    .map_err(ipc_json_err)?;
    check_cli_history_page(&page)?;
    Ok(page)
}

pub(crate) async fn try_handle_session_cli_control(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    req_type: &str,
    payload: &Value,
) -> Option<Response> {
    match req_type {
        "session/resolve-workspace" => {
            Some(handle_resolve_workspace_control(st, headers, payload).await)
        }
        "session/list" => Some(handle_list_control(st, headers, payload).await),
        "session/status" | "session/cli-history" => {
            Some(handle_session_read(st, headers, req_type, payload).await)
        }
        _ => None,
    }
}

pub(crate) async fn handle_resolve_workspace_control(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    payload: &Value,
) -> Response {
    let requested = non_empty_trimmed(payload.get("workspaceId").and_then(Value::as_str));
    let caller = local_host_caller(st, requested.as_deref());
    let service = Arc::clone(&st.service);
    let res = tokio::task::spawn_blocking(move || {
        resolve_cli_workspace(service.as_ref(), &caller, requested.as_deref(), true)
    })
    .await;
    match res {
        Ok(Ok(ws)) => session_control_ok(
            headers,
            &[json!({
                "type": "session/resolve-workspace_response",
                "workspaceId": ws.0,
            })],
        ),
        Ok(Err(e)) => session_control_port_err(headers, &e),
        Err(e) => session_control_port_err(
            headers,
            &PortError::new(PortErrorKind::Internal, e.to_string()),
        ),
    }
}

pub(crate) async fn handle_list_control(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    payload: &Value,
) -> Response {
    let requested = non_empty_trimmed(payload.get("workspaceId").and_then(Value::as_str));
    let params: McpSessionListQuery = match payload.get("params") {
        None | Some(Value::Null) => McpSessionListQuery::default(),
        Some(v) => match serde_json::from_value(v.clone()) {
            Ok(parsed) => parsed,
            Err(e) => {
                return session_control_port_err(
                    headers,
                    &PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("invalid session list query: {e}"),
                    ),
                );
            }
        },
    };
    let caller = local_host_caller(st, requested.as_deref());
    let service = Arc::clone(&st.service);
    let res = tokio::task::spawn_blocking(move || -> PortResult<(WorkspaceId, Value)> {
        let ws = resolve_cli_workspace(service.as_ref(), &caller, requested.as_deref(), true)?;
        let resp = service.query(
            &caller,
            AppQuery::McpListSessions {
                workspace_id: ws.clone(),
                params,
            },
        )?;
        match resp {
            AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload }) => {
                Ok((ws, payload))
            }
            AppResponse::McpSessionRead(McpSessionReadOutcome::Error { error }) => {
                Err(mcp_structured_error_to_port_error(&error))
            }
            _ => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected session list response",
            )),
        }
    })
    .await;
    match res {
        Ok(Ok((ws, result))) => session_control_ok(
            headers,
            &[json!({
                "type": "session/list_response",
                "workspaceId": ws.0,
                "result": result,
            })],
        ),
        Ok(Err(e)) => session_control_port_err(headers, &e),
        Err(e) => session_control_port_err(
            headers,
            &PortError::new(PortErrorKind::Internal, e.to_string()),
        ),
    }
}

async fn read_daemon_session(
    state: &Arc<ServerState>,
    requested: Option<String>,
    session_id: String,
    read: SessionRead,
) -> PortResult<(WorkspaceId, Value)> {
    let state = Arc::clone(state);
    tokio::task::spawn_blocking(move || {
        read_session(
            state.service.as_ref(),
            |ws| local_host_caller(&state, ws),
            requested.as_deref(),
            &session_id,
            read,
        )
    })
    .await
    .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
}

async fn handle_session_read(
    st: &Arc<ServerState>,
    headers: &HeaderMap,
    req_type: &str,
    payload: &Value,
) -> Response {
    let Some(session_id) = non_empty_trimmed(payload["sessionId"].as_str()) else {
        return session_control_port_err(
            headers,
            &PortError::new(PortErrorKind::InvalidInput, "sessionId must not be empty"),
        );
    };
    let requested = non_empty_trimmed(payload["workspaceId"].as_str())
        .or_else(|| (payload["localOnly"] == true).then(|| "local".to_string()));
    let read = if req_type == "session/cli-history" {
        match ipc_history_window(payload) {
            Ok(window) => SessionRead::History { window },
            Err(err) => return session_control_port_err(headers, &err),
        }
    } else {
        SessionRead::Status
    };
    let is_status = matches!(read, SessionRead::Status);
    match read_daemon_session(st, requested, session_id.clone(), read).await {
        Ok((ws, value)) => {
            let reply = if is_status {
                json!({
                    "type": "session/status_response",
                    "workspaceId": ws.0,
                    "sessionId": session_id,
                    "value": value,
                })
            } else {
                json!({
                    "type": "session/cli-history_response",
                    "workspaceId": ws.0,
                    "result": value,
                })
            };
            session_control_ok(headers, &[reply])
        }
        Err(err) => session_control_port_err(headers, &err),
    }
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

// Only lookups accept a selector. Mutations are bound to the resolved
// workspace and session, including the cancel following an accepted chat.
#[derive(Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
enum SessionControl<'a> {
    #[serde(rename = "session/status")]
    Status {
        #[serde(skip_serializing_if = "Option::is_none")]
        workspace_id: Option<&'a str>,
        session_id: &'a str,
    },
    #[serde(rename = "session/cli-history")]
    History {
        #[serde(skip_serializing_if = "Option::is_none")]
        workspace_id: Option<&'a str>,
        session_id: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cursor: Option<&'a str>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        all: bool,
    },
    #[serde(rename = "session/chat")]
    Chat {
        workspace_id: &'a str,
        session_id: &'a str,
        user_turn_id: &'a str,
        acp_session_config: &'a Value,
    },
    #[serde(rename = "session/steer")]
    Steer {
        workspace_id: &'a str,
        session_id: &'a str,
        user_turn_id: &'a str,
        prompt: &'a str,
        input_config: &'a Value,
    },
    #[serde(rename = "session/cancel")]
    Cancel {
        workspace_id: &'a str,
        session_id: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        turn_id: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pause_inbox: Option<bool>,
    },
}

impl SessionControl<'_> {
    fn send(self, meta: &DaemonRunMetadata) -> PortResult<Value> {
        post_session_control(meta, &serde_json::to_value(self).map_err(ipc_json_err)?)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiveSession {
    workspace_id: String,
    session_id: String,
    value: Value,
}

impl LiveSession {
    fn resolve(
        meta: &DaemonRunMetadata,
        requested: Option<&str>,
        session_id: &str,
    ) -> PortResult<Self> {
        let reply = SessionControl::Status {
            workspace_id: requested.map(str::trim).filter(|id| !id.is_empty()),
            session_id,
        }
        .send(meta)?;
        let session: Self = serde_json::from_value(reply).map_err(ipc_json_err)?;
        // Older daemons echoed the selector in the envelope even on a prefix match.
        if session.session_id != session_id
            || session.workspace_id.trim().is_empty()
            || !matches_session_workspace(requested, &session.workspace_id)
            || !session.value.is_object()
            || session.value["summary"]["id"]
                .as_str()
                .is_some_and(|id| id != session_id)
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "Session lookup did not confirm the requested session",
            ));
        }
        Ok(session)
    }
}

// Keep display and interrupt targeting on the same pre-admission snapshot.
// The alternate field names come from previous daemon versions.
fn execution_snapshot(status: &Value) -> (&str, Option<&str>) {
    let execution = &status["execution"];
    let state = [
        &execution["executionState"],
        &status["executionState"],
        &status["summary"]["executionState"],
        &status["state"],
    ]
    .into_iter()
    .find_map(Value::as_str)
    .unwrap_or("unknown");
    let target = [
        &execution["activeTurnId"],
        &execution["activeAssistantTurnId"],
        &status["activeTurnId"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .map(str::trim)
    .find(|id| !id.is_empty());
    (state, target)
}

fn format_history_output(
    workspace_id: &str,
    session_id: &str,
    payload: Value,
    limit: Option<usize>,
    json_mode: bool,
    all: bool,
) -> PortResult<String> {
    let Value::Object(mut obj) = payload else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Invalid CLI history response",
        ));
    };
    let items = obj
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "Missing CLI history items"))?;
    // Older hosts ignore --all and indicate additional history with a cursor alone.
    let has_more = obj.get("hasMore").and_then(Value::as_bool) == Some(true)
        || obj
            .get("nextCursor")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        || ((all || !obj.contains_key("hasMore"))
            && obj
                .get("total")
                .and_then(Value::as_u64)
                .is_some_and(|count| count > items.len() as u64));
    let has_partial_item = items.iter().any(|item| {
        item.get("truncated").and_then(Value::as_bool) == Some(true)
            || item
                .get("omittedBytes")
                .and_then(Value::as_u64)
                .is_some_and(|bytes| bytes > 0)
    });
    if has_partial_item || (all && has_more) || (has_more && limit.is_some_and(|n| items.len() < n))
    {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Daemon returned a partial transcript. Update and restart the daemon for complete CLI history.",
        ));
    }
    if json_mode {
        obj.insert("hasMore".to_string(), Value::Bool(has_more));
        obj.insert("ok".to_string(), Value::Bool(true));
        if !workspace_id.trim().is_empty() && workspace_id.trim() != "*" {
            obj.insert(
                "workspaceId".to_string(),
                Value::String(workspace_id.to_string()),
            );
        }
        if !obj.contains_key("sessionId") {
            obj.insert(
                "sessionId".to_string(),
                Value::String(session_id.to_string()),
            );
        }
        return serde_json::to_string_pretty(&Value::Object(obj)).map_err(ipc_json_err);
    }
    if items.is_empty() {
        return Ok("No history entries found.".to_string());
    }
    let mut lines = Vec::with_capacity(items.len());
    for item in items {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("-");
        let role = item
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let text = item
            .get("text")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                item.get("items")
                    .and_then(Value::as_array)
                    .map(|parts| {
                        parts
                            .iter()
                            .filter_map(|p| p.get("text").and_then(Value::as_str))
                            .collect::<Vec<_>>()
                            .join("")
                    })
                    .unwrap_or_default()
            });
        lines.push(format!("[{role}] ({id}) {text}"));
    }
    Ok(lines.join("\n"))
}

fn format_status_output(
    workspace_id: &str,
    session_id: &str,
    mut status: Value,
    json_mode: bool,
) -> PortResult<String> {
    let summary = &status["summary"];
    let (exec_state, active_turn) = execution_snapshot(&status);
    let phase = [
        &status["phase"],
        &status["execution"]["phase"],
        &status["state"],
    ]
    .into_iter()
    .find_map(Value::as_str)
    .unwrap_or("unknown");
    let archived = status["archived"]
        .as_bool()
        .or_else(|| summary["archived"].as_bool())
        .unwrap_or(false);
    let machine = status["machineId"]
        .as_str()
        .or_else(|| summary["machineId"].as_str());

    if !json_mode {
        return Ok([
            format!("id: {session_id}"),
            format!("workspace: {workspace_id}"),
            format!("machine: {}", machine.unwrap_or("-")),
            format!("executionState: {exec_state}"),
            format!("phase: {phase}"),
            format!("archived: {}", if archived { "yes" } else { "no" }),
            format!("activeTurn: {}", active_turn.unwrap_or("-")),
        ]
        .join(
            "
",
        ));
    }
    // Preserve daemon-specific fields without cloning the entire status payload.
    let (exec_state, phase) = (Value::from(exec_state), Value::from(phase));
    let (machine, active_turn) = (machine.map(Value::from), active_turn.map(Value::from));
    status["ok"] = true.into();
    status["workspaceId"] = workspace_id.into();
    status["sessionId"] = session_id.into();
    status["executionState"] = exec_state;
    status["phase"] = phase;
    status["archived"] = archived.into();
    if let Some(id) = machine {
        status["machineId"] = id;
    }
    if let Some(id) = active_turn {
        status["activeTurnId"] = id;
    }
    serde_json::to_string_pretty(&status).map_err(ipc_json_err)
}

pub(crate) fn execute_live_list(
    meta: &DaemonRunMetadata,
    args: &SessionListArgs,
) -> PortResult<String> {
    validate_list_args(args)?;
    let mut req = Map::new();
    req.insert(
        "type".to_string(),
        Value::String("session/list".to_string()),
    );
    if let Some(ws) = non_empty_trimmed(args.workspace.as_deref()) {
        req.insert("workspaceId".to_string(), Value::String(ws));
    }
    req.insert("params".to_string(), build_list_arguments(args));
    let resp = post_session_control(meta, &Value::Object(req))?;
    let workspace_id = resp
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("local");
    let result = resp.get("result").ok_or_else(|| {
        PortError::new(
            PortErrorKind::Internal,
            "missing result in session/list response",
        )
    })?;
    format_list_output(workspace_id, result, args.json)
}

pub(crate) fn execute_offline_list(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    args: &SessionListArgs,
) -> PortResult<String> {
    validate_list_args(args)?;
    let workspace_id = resolve_cli_workspace(service, caller, args.workspace.as_deref(), true)?;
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
            Err(mcp_structured_error_to_port_error(&error))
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
    let workspace_id = resolve_live_workspace(meta, args.workspace.as_deref())?;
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
    let new_branch = non_empty_trimmed(args.new_branch.as_deref());
    if local_project_id.is_some() || branch.is_some() || new_branch.is_some() || args.worktree {
        let mut proj = Map::new();
        if let Some(pid) = local_project_id {
            proj.insert("localProjectId".to_string(), Value::String(pid));
        }
        if let Some(b) = branch {
            proj.insert("branch".to_string(), Value::String(b));
        }
        if let Some(nb) = new_branch {
            proj.insert("newBranch".to_string(), Value::String(nb));
        }
        if args.worktree {
            proj.insert("useWorktree".to_string(), Value::Bool(true));
        }
        req.insert("project".to_string(), Value::Object(proj));
    }

    drop(post_session_control(meta, &Value::Object(req))?);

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

/// Bind cancellation before admission, but send it only after the daemon
/// accepts the new turn. Never retarget a successor or replay accepted input.
fn submit_chat(
    session: &LiveSession,
    mode: DeliveryMode,
    user_turn_id: &str,
    config: &Value,
    mut post: impl FnMut(SessionControl<'_>) -> PortResult<Value>,
) -> PortResult<&'static str> {
    let workspace_id = session.workspace_id.as_str();
    let session_id = session.session_id.as_str();
    if mode == DeliveryMode::Steer {
        let reply = post(SessionControl::Steer {
            workspace_id,
            session_id,
            user_turn_id,
            input_config: config,
            prompt: config["prompt"].as_str().unwrap_or_default(),
        })?;
        if reply["applied"] == true {
            return Ok("steered");
        }
        let msg = reply["error"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| reply["disposition"].as_str())
            .unwrap_or("Session steer was not applied");
        return Err(PortError::new(PortErrorKind::Conflict, msg));
    }
    let (state, target) = execution_snapshot(&session.value);
    let ack = post(SessionControl::Chat {
        workspace_id,
        session_id,
        user_turn_id,
        acp_session_config: config,
    })?;
    if ack["sessionId"] != session_id
        || ack["userTurnId"] != user_turn_id
        || ack.get("workspaceId").is_some_and(|id| id != workspace_id)
        || ack["success"] == false
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "Session chat admission unconfirmed",
        ));
    }

    if let (DeliveryMode::Interrupt, Some(turn_id)) = (mode, target) {
        // The input is already admitted. A failed cancellation leaves it queued.
        if let Ok(reply) = post(SessionControl::Cancel {
            workspace_id,
            session_id,
            turn_id: Some(turn_id),
            pause_inbox: Some(false),
        }) && reply["sessionId"] == session_id
            && reply["success"] == true
            && reply["applied"] == true
        {
            return Ok("interrupt_requested");
        }
    }
    Ok(if target.is_some() || state == "busy" {
        "queued"
    } else {
        "dispatched"
    })
}

fn read_chat_prompt(args: &SessionChatArgs) -> PortResult<String> {
    use std::io::Read;
    let Some(path) = args.prompt_file.as_deref() else {
        return resolve_prompt(args.prompt.as_deref(), args.prompt_arg.as_deref());
    };
    let content = if path == "-" {
        let mut input = String::new();
        std::io::stdin().read_to_string(&mut input).map(|_| input)
    } else {
        std::fs::read_to_string(path)
    }
    .map_err(|err| {
        PortError::from_source(
            PortErrorKind::InvalidInput,
            format!("cannot read prompt from '{path}': {err}"),
            err,
        )
    })?;
    non_empty_trimmed(Some(&content))
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "prompt input is empty"))
}

pub(crate) fn execute_live_chat(
    meta: &DaemonRunMetadata,
    args: &SessionChatArgs,
) -> PortResult<String> {
    validate_chat_args(args)?;
    let prompt = read_chat_prompt(args)?;
    let mcp_server_ids = parse_mcp_server_ids(args.mcp_server_ids.as_deref())?;
    let session = LiveSession::resolve(meta, args.workspace.as_deref(), &args.session_id)?;
    let workspace_id = &session.workspace_id;
    let user_turn_id = next_generated_id("turn");

    let acp_cfg = build_acp_session_config(
        &prompt,
        None,
        args.mode.as_deref(),
        args.model.as_deref(),
        mcp_server_ids,
    );
    let delivery = submit_chat(
        &session,
        args.delivery_mode,
        &user_turn_id,
        &acp_cfg,
        |request| request.send(meta),
    )?;

    if args.json {
        serde_json::to_string_pretty(&SessionChatOutput {
            delivery,
            ok: true,
            session_id: &args.session_id,
            workspace_id,
            user_turn_id: &user_turn_id,
        })
        .map_err(ipc_json_err)
    } else {
        Ok(format!(
            "Sent turn {user_turn_id} to session {}\ndelivery: {delivery}",
            args.session_id
        ))
    }
}

pub(crate) fn execute_live_status(
    meta: &DaemonRunMetadata,
    args: &SessionStatusArgs,
) -> PortResult<String> {
    validate_session_id(&args.session_id)?;
    let session = LiveSession::resolve(meta, args.workspace.as_deref(), &args.session_id)?;
    format_status_output(
        &session.workspace_id,
        &session.session_id,
        session.value,
        args.json,
    )
}

pub(crate) fn execute_offline_status(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    args: &SessionStatusArgs,
) -> PortResult<String> {
    validate_session_id(&args.session_id)?;
    let (ws, val) = read_session(
        service,
        |_| caller.clone(),
        args.workspace.as_deref(),
        &args.session_id,
        SessionRead::Status,
    )?;
    format_status_output(&ws.0, &args.session_id, val, args.json)
}

pub(crate) fn execute_live_history(
    meta: &DaemonRunMetadata,
    args: &SessionHistoryArgs,
) -> PortResult<String> {
    let window = validate_history_args(args)?;
    let (limit, cursor, all) = match &window {
        CliHistoryWindow::Latest { limit, cursor } => (Some(limit.get()), cursor.as_deref(), false),
        CliHistoryWindow::All => (None, None, true),
    };
    let mut resp = SessionControl::History {
        workspace_id: non_empty_trimmed(args.workspace.as_deref()).as_deref(),
        session_id: &args.session_id,
        limit,
        cursor,
        all,
    }
    .send(meta)?;
    let result = resp.get_mut("result").map(Value::take).ok_or_else(|| {
        PortError::new(
            PortErrorKind::Internal,
            "missing result in session/cli-history response",
        )
    })?;
    let ws = resp
        .get("workspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !matches_session_workspace(args.workspace.as_deref(), ws) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "Session history came from a different workspace",
        ));
    }
    if args.cursor.is_some() && !result.get("hasMore").is_some_and(Value::is_boolean) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Daemon does not support history pagination",
        ));
    }
    format_history_output(ws, &args.session_id, result, limit, args.json, all)
}

pub(crate) fn execute_offline_history(
    service: &dyn ApplicationService,
    caller: &VerifiedPrincipal,
    args: &SessionHistoryArgs,
) -> PortResult<String> {
    let window = validate_history_args(args)?;
    let (limit, all) = match &window {
        CliHistoryWindow::Latest { limit, .. } => (Some(limit.get()), false),
        CliHistoryWindow::All => (None, true),
    };
    let (ws, payload) = read_session(
        service,
        |_| caller.clone(),
        args.workspace.as_deref(),
        &args.session_id,
        SessionRead::History { window },
    )?;
    format_history_output(&ws.0, &args.session_id, payload, limit, args.json, all)
}

pub(crate) fn execute_live_stop(
    meta: &DaemonRunMetadata,
    args: &SessionStopArgs,
) -> PortResult<String> {
    validate_session_id(&args.session_id)?;
    let session = LiveSession::resolve(meta, args.workspace.as_deref(), &args.session_id)?;
    let workspace_id = &session.workspace_id;
    let resp_val = SessionControl::Cancel {
        workspace_id,
        session_id: &session.session_id,
        turn_id: args
            .turn_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty()),
        pause_inbox: None,
    }
    .send(meta)?;
    if resp_val.get("success").and_then(Value::as_bool) == Some(false) {
        let msg = resp_val
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("session stop failed");
        return Err(PortError::new(PortErrorKind::Conflict, msg));
    }
    // `applied` reflects whether a live turn was actually cancelled. A daemon that predates
    // this field omits it; keep the historical "always stopped" behavior in that case.
    let applied = resp_val
        .get("applied")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    if args.json {
        serde_json::to_string_pretty(&SessionStopOutput {
            ok: true,
            session_id: &args.session_id,
            workspace_id,
            stopped: applied,
            turn_id: args.turn_id.as_deref(),
        })
        .map_err(ipc_json_err)
    } else if applied {
        Ok(format!("Stopped session {}", args.session_id))
    } else {
        Ok(format!(
            "No active turn matched; session {} unchanged",
            args.session_id
        ))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DispatchPlan, OneShotAction, parse_cli_args};

    #[test]
    fn interrupt_binds_the_prior_turn_and_requires_admission() {
        let plan = parse_cli_args(&[
            "session".into(),
            "chat".into(),
            "s".into(),
            "continue".into(),
            "--delivery-mode".into(),
            "interrupt".into(),
        ])
        .unwrap();
        assert!(
            matches!(plan, DispatchPlan::OneShot(OneShotAction::SessionChat(args))
            if args.delivery_mode == DeliveryMode::Interrupt)
        );
        let session = LiveSession {
            workspace_id: "w".into(),
            session_id: "s".into(),
            value: json!({"execution":{"activeTurnId":"old"}}),
        };
        for admitted in [false, true] {
            let mut cancelled = None;
            let result = submit_chat(
                &session,
                DeliveryMode::Interrupt,
                "new",
                &Value::Null,
                |message| match message {
                    SessionControl::Chat {
                        session_id,
                        user_turn_id,
                        ..
                    } => Ok(
                        json!({"sessionId":session_id,"userTurnId":user_turn_id,"success":admitted}),
                    ),
                    SessionControl::Cancel {
                        session_id,
                        turn_id,
                        pause_inbox,
                        ..
                    } => {
                        cancelled = Some((turn_id.map(str::to_owned), pause_inbox));
                        Ok(json!({"sessionId":session_id,"success":true,"applied":true}))
                    }
                    _ => unreachable!(),
                },
            );
            if admitted {
                assert_eq!(result.unwrap(), "interrupt_requested");
                assert_eq!(cancelled, Some((Some("old".into()), Some(false))));
            } else {
                assert!(result.is_err());
                assert_eq!(cancelled, None);
            }
        }
    }

    #[test]
    fn parse_session_history_supports_workspace_limit_offline_and_json() {
        let plan = parse_cli_args(&[
            "session".into(),
            "history".into(),
            "sess-123".into(),
            "--workspace".into(),
            "ws-cloud-1".into(),
            "--limit".into(),
            "5".into(),
            "--cursor".into(),
            "before-5".into(),
            "--offline".into(),
            "--json".into(),
        ])
        .expect("parse session history");
        assert_eq!(
            plan,
            DispatchPlan::OneShot(OneShotAction::SessionHistory(SessionHistoryArgs {
                workspace: Some("ws-cloud-1".into()),
                limit: Some(5),
                cursor: Some("before-5".into()),
                all: false,
                offline: true,
                session_id: "sess-123".into(),
                json: true,
            }))
        );
    }

    #[test]
    fn validate_history_args_rejects_empty_session_and_zero_limit() {
        let empty = SessionHistoryArgs {
            workspace: None,
            limit: None,
            cursor: None,
            all: false,
            offline: false,
            session_id: "   ".into(),
            json: false,
        };
        assert!(validate_history_args(&empty).is_err());

        let zero_limit = SessionHistoryArgs {
            workspace: Some("ws-1".into()),
            limit: Some(0),
            cursor: None,
            all: false,
            offline: false,
            session_id: "sess-1".into(),
            json: true,
        };
        assert!(validate_history_args(&zero_limit).is_err());
    }

    #[test]
    fn cli_history_window_distinguishes_all_from_the_default_and_preserves_legacy_turns() {
        let plan = parse_cli_args(&[
            "session".into(),
            "history".into(),
            "sess-1".into(),
            "--all".into(),
        ])
        .expect("parse full history");
        let DispatchPlan::OneShot(OneShotAction::SessionHistory(args)) = plan else {
            panic!("expected session history");
        };
        let all = validate_history_args(&args).expect("full history");
        assert_eq!(all, ipc_history_window(&json!({"all":true})).unwrap());
        assert!(ipc_history_window(&json!({"all":true,"limit":2})).is_err());
        assert!(ipc_history_window(&json!({"all":true,"cursor":"c"})).is_err());
        assert!(ipc_history_window(&json!({"limit":0})).is_err());
        assert!(ipc_history_window(&json!({"limit":-1})).is_err());
        assert!(ipc_history_window(&json!({"limit":1.5})).is_err());
        assert!(ipc_history_window(&json!({"cursor":" "})).is_err());

        let mut turns: Vec<_> = (0..26)
            .map(|i| HistoryTurnRecord {
                turn_id: lody_app::TurnId(format!("t{i}")),
                author_user_id: None,
                user_prompt: format!("question {i}"),
                assistant_blocks: vec![HistoryBlock::Text {
                    text: format!("reply {i}"),
                }],
                outcome: Some(lody_app::TurnTerminalOutcome::Finished),
            })
            .collect();
        let default =
            legacy_cli_history("sess-1", &turns, ipc_history_window(&json!({})).unwrap()).unwrap();
        assert_eq!(default["total"], 52);
        assert_eq!(default["hasMore"], true);
        assert_eq!(default["items"].as_array().unwrap().len(), 50);
        assert_eq!(default["items"][0]["id"], "t1");
        let previous =
            ipc_history_window(&json!({"cursor":default["nextCursor"]})).expect("cursor");
        assert!(legacy_cli_history("other", &turns, previous.clone()).is_err());
        let first_page = legacy_cli_history("sess-1", &turns, previous).expect("oldest page");
        assert_eq!(first_page["total"], 52);
        assert_eq!(first_page["items"][1]["id"], "assistant:t0");
        assert!(first_page.get("nextCursor").is_none());
        let first_json: Value = serde_json::from_str(
            &format_history_output("local", "sess-1", first_page, Some(50), true, false)
                .expect("JSON"),
        )
        .expect("valid JSON");
        assert_eq!(first_json["hasMore"], false);
        let full = legacy_cli_history("sess-1", &turns, all).unwrap();
        assert_eq!(full["hasMore"], false);
        assert_eq!(full["items"].as_array().unwrap().len(), 52);
        assert_eq!(full["items"][51]["text"], "reply 25");

        let first = turns.first_mut().unwrap();
        first.assistant_blocks.clear();
        first.outcome = None;
        let missing = legacy_cli_history("sess-1", &turns, CliHistoryWindow::All).unwrap();
        assert_eq!(missing["total"], 51);
        assert_eq!(missing["items"][1]["index"], 1);
        assert_eq!(missing["items"][1]["id"], "t1");
    }

    #[test]
    fn format_history_output_preserves_workspace_session_and_text_lines() {
        let payload = json!({
            "items": [
                { "id": "t1", "role": "user", "text": "hello" },
                { "id": "t2", "role": "assistant", "items": [{ "type": "text", "text": "world" }] }
            ],
            "hasMore": false
        });
        let json_out =
            format_history_output("ws-cloud", "sess-1", payload.clone(), None, true, false)
                .expect("json");
        let parsed: Value = serde_json::from_str(&json_out).expect("valid json");
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["workspaceId"], "ws-cloud");
        assert_eq!(parsed["sessionId"], "sess-1");
        assert_eq!(parsed["items"].as_array().map(Vec::len), Some(2));

        let text_out =
            format_history_output("ws-cloud", "sess-1", payload, None, false, true).expect("text");
        assert!(text_out.contains("[user] (t1) hello"));
        assert!(text_out.contains("[assistant] (t2) world"));

        let old =
            json!({"items":[{"id":"last","role":"assistant","text":"end"}],"nextCursor":"older"});
        let plain = format_history_output("ws", "s", old.clone(), Some(1), true, false).unwrap();
        let page: Value = serde_json::from_str(&plain).unwrap();
        assert_eq!(page["hasMore"], true);
        assert_eq!(page["nextCursor"], "older");
        assert!(page.get("total").is_none());
        assert!(format_history_output("ws", "s", old.clone(), Some(50), true, false).is_err());
        assert!(format_history_output("ws", "s", old, None, true, true).is_err());
        assert!(
            format_history_output(
                "ws",
                "s",
                json!({"items":[{"truncated":true}]}),
                None,
                false,
                true
            )
            .is_err()
        );
        assert!(
            format_history_output(
                "ws",
                "s",
                json!({"items":[{"omittedBytes":12}]}),
                None,
                false,
                true
            )
            .is_err()
        );
        assert!(
            format_history_output(
                "ws",
                "s",
                json!({"items":[{"id":"a"}],"total":2}),
                None,
                false,
                true
            )
            .is_err()
        );
        let blank_cursor = format_history_output(
            "ws",
            "s",
            json!({"items":[{"id":"a","role":"user","text":"only"}],"nextCursor":"   "}),
            Some(50),
            true,
            false,
        )
        .unwrap();
        let blank_page: Value = serde_json::from_str(&blank_cursor).unwrap();
        assert_eq!(blank_page["hasMore"], false);
    }

    #[test]
    fn steer_delivery_mode_parses_and_posts_session_steer() {
        let plan = parse_cli_args(&[
            "session".into(),
            "chat".into(),
            "s".into(),
            "redirect now".into(),
            "--delivery-mode".into(),
            "steer".into(),
            "--mode".into(),
            "plan".into(),
            "--model".into(),
            "opus".into(),
        ])
        .expect("parse session chat --delivery-mode steer");
        assert!(matches!(
            plan,
            DispatchPlan::OneShot(OneShotAction::SessionChat(ref args))
                if args.delivery_mode == DeliveryMode::Steer
                    && args.mode.as_deref() == Some("plan")
                    && args.model.as_deref() == Some("opus")
        ));

        let session = LiveSession {
            workspace_id: "w".into(),
            session_id: "s".into(),
            value: Value::Null,
        };
        let config =
            build_acp_session_config("redirect now", None, Some("plan"), Some("opus"), None);
        let ok = submit_chat(
            &session,
            DeliveryMode::Steer,
            "turn-steer-1",
            &config,
            |message| {
                let request = serde_json::to_value(message).unwrap();
                assert_eq!(request["type"], "session/steer");
                assert_eq!(request["prompt"], "redirect now");
                assert_eq!(request["inputConfig"], config);
                Ok(json!({
                    "type": "session/steer_response",
                    "sessionId": "s",
                    "userTurnId": "turn-steer-1",
                    "applied": true,
                    "disposition": "applied"
                }))
            },
        )
        .expect("steer applied");
        assert_eq!(ok, "steered");
        let err = submit_chat(
            &session,
            DeliveryMode::Steer,
            "turn-steer-1",
            &config,
            |_| {
                Ok(json!({
                    "type": "session/steer_response",
                    "sessionId": "s",
                    "userTurnId": "turn-steer-1",
                    "applied": false,
                    "disposition": "no-active-turn",
                    "error": "No active turn"
                }))
            },
        )
        .expect_err("unapplied steer must return error");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(err.message.contains("No active turn"));
    }

    #[test]
    fn session_create_validates_worktree_branch_and_new_branch_flags() {
        let plan = parse_cli_args(&[
            "session".into(),
            "create".into(),
            "--local-project".into(),
            "proj-1".into(),
            "--worktree".into(),
            "--branch".into(),
            "main".into(),
            "--new-branch".into(),
            "feat/custom".into(),
            "implement feature".into(),
        ])
        .expect("parse session create with --branch and --new-branch");
        let DispatchPlan::OneShot(OneShotAction::SessionCreate(args)) = plan else {
            panic!("expected SessionCreate");
        };
        assert_eq!(args.branch.as_deref(), Some("main"));
        assert_eq!(args.new_branch.as_deref(), Some("feat/custom"));
        assert!(args.worktree);
        validate_create_args(&args).expect("valid create args");

        let mut worktree_without_project = args.clone();
        worktree_without_project.local_project = None;
        worktree_without_project.branch = None;
        worktree_without_project.new_branch = None;
        let err = validate_create_args(&worktree_without_project).unwrap_err();
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
        assert!(err.message.contains("--local-project"));

        let mut new_branch_without_project = args.clone();
        new_branch_without_project.local_project = None;
        new_branch_without_project.worktree = false;
        new_branch_without_project.branch = None;
        let err = validate_create_args(&new_branch_without_project).unwrap_err();
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
        assert!(err.message.contains("--new-branch"));

        let mut bad = args;
        bad.new_branch = Some("feat..bar".to_string());
        assert_eq!(
            validate_create_args(&bad).unwrap_err().kind,
            PortErrorKind::InvalidInput
        );
    }
}
