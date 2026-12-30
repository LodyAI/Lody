// Split out from mcp_session_read.rs to keep module sizes within architecture limits.
use chrono::{DateTime, SecondsFormat, Utc};
use lody_app::{
    AppResponse, HistoryBlock, HistoryTurnRecord, McpExecutionContextFilter, McpPullRequestFilter,
    McpSessionReadOutcome, McpStructuredError, TurnId, TurnTerminalOutcome, UserId,
};
pub(super) use lody_ports::format_iso_millis;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const MCP_PRE_START_WINDOW_MS: i64 = 30_000;
pub(super) const FAILURE_DIRECTORY_SCAN_ROWS: usize = 64;
pub(super) const FAILURE_NOTICE_SCAN_ROWS: usize = 16;
pub(super) const DEFAULT_TURN_READ_CHARS: usize = 8_000;
pub(super) const FULL_UUID_LENGTH: usize = 36;
pub(super) const MIN_PREFIX_LENGTH: usize = 4;
pub(super) const MAX_HINTS: usize = 5;

#[derive(Debug, Clone)]
pub(super) struct NormalizedSessionMeta {
    pub(super) id: String,
    pub(super) title: Option<String>,
    pub(super) created_at_ms: i64,
    pub(super) last_activity_ms: i64,
    pub(super) archived: bool,
    pub(super) owner_user_id: String,
    pub(super) has_explicit_owner: bool,
    pub(super) machine_id: String,
    pub(super) agent_config_id: Option<String>,
    pub(super) agent_role_id: Option<String>,
    pub(super) opened_by_session_id: Option<String>,
    pub(super) opened_by_root_session_id: Option<String>,
    pub(super) parent_session_id: Option<String>,
    pub(super) parent_conversation_id: Option<Option<String>>,
    pub(super) child_session_placement: Option<String>,
    pub(super) settled_at_ms: Option<i64>,
    pub(super) execution_context: Value,
    pub(super) branch: Option<String>,
    pub(super) pull_requests: Vec<NormalizedPr>,
    pub(super) config_options: Option<Vec<Value>>,
    pub(super) queue_pending: bool,
    pub(super) queue_updated: bool,
    pub(super) history_backend: Option<String>,
    pub(super) latest_user_msg_id: Option<String>,
    pub(super) last_handled_user_msg_id: Option<String>,
    pub(super) processing_user_msg_id: Option<String>,
    pub(super) steer_turn_statuses: BTreeMap<String, String>,
    pub(super) retired_user_turns: BTreeSet<String>,
}

impl NormalizedSessionMeta {
    /// A chat session with only identity fields known; callers override the rest.
    pub(super) fn minimal(
        id: String,
        owner_user_id: String,
        machine_id: String,
        now_ms: i64,
    ) -> Self {
        Self {
            id,
            title: None,
            created_at_ms: now_ms,
            last_activity_ms: now_ms,
            archived: false,
            owner_user_id,
            has_explicit_owner: false,
            machine_id,
            agent_config_id: None,
            agent_role_id: None,
            opened_by_session_id: None,
            opened_by_root_session_id: None,
            parent_session_id: None,
            parent_conversation_id: None,
            child_session_placement: None,
            settled_at_ms: None,
            execution_context: json!({ "kind": "chat" }),
            branch: None,
            pull_requests: Vec::new(),
            config_options: None,
            queue_pending: false,
            queue_updated: false,
            history_backend: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            steer_turn_statuses: BTreeMap::new(),
            retired_user_turns: BTreeSet::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct NormalizedPr {
    pub(super) url: String,
    pub(super) status: String,
}

#[derive(Debug, Clone)]
pub(super) struct LiveSignal {
    pub(super) working: bool,
    pub(super) live_status: Option<&'static str>,
    pub(super) source: &'static str,
    pub(super) observed_at_ms: i64,
    pub(super) fresh: bool,
    pub(super) turn_started_at: Option<u64>,
    pub(super) last_output_at: Option<u64>,
    pub(super) current_action: Option<String>,
    pub(super) queued_inputs: usize,
    pub(super) active_turn_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionListCursor {
    pub(super) v: u8,
    pub(super) fingerprint: String,
    pub(super) last_activity_at: String,
    pub(super) id: String,
}

pub(super) fn ok_json(payload: Value) -> AppResponse {
    AppResponse::McpSessionRead(McpSessionReadOutcome::Json { payload })
}

pub(super) fn ok_text(text: String) -> AppResponse {
    AppResponse::McpSessionRead(McpSessionReadOutcome::Text { text })
}

pub(super) fn mcp_err(
    code: impl Into<String>,
    message: impl Into<String>,
    retryable: bool,
) -> AppResponse {
    AppResponse::McpSessionRead(McpSessionReadOutcome::Error {
        error: McpStructuredError::new(code, message, retryable),
    })
}

pub(super) fn parse_timestamp_ms(val: Option<&Value>) -> Option<i64> {
    let val = val?;
    if let Some(n) = val.as_i64() {
        return Some(n);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
    {
        return Some(f as i64);
    }
    val.as_str().and_then(parse_iso_ms)
}

pub(super) fn parse_iso_ms(raw: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(raw.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub(super) fn non_empty_str<'a>(
    map: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Option<&'a str> {
    map.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub(super) fn summarize_project_ref(project: Option<&Value>) -> Value {
    let Some(obj) = project.and_then(Value::as_object) else {
        return json!({ "kind": "chat" });
    };
    let kind = obj
        .get("kind")
        .or_else(|| obj.get("type"))
        .and_then(Value::as_str)
        .map(str::trim);
    match kind {
        Some("github") => {
            if let Some(repo) = obj
                .get("repo")
                .or_else(|| obj.get("repoFullName"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                json!({ "kind": "github", "repo": repo })
            } else {
                json!({ "kind": "chat" })
            }
        }
        Some("local") => {
            if let Some(pid) = obj
                .get("localProjectId")
                .or_else(|| obj.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                json!({ "kind": "local", "projectId": pid })
            } else {
                json!({ "kind": "chat" })
            }
        }
        _ => json!({ "kind": "chat" }),
    }
}

pub(super) fn parse_pull_requests(fields: &serde_json::Map<String, Value>) -> Vec<NormalizedPr> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    if let Some(arr) = fields
        .get("linkedPullRequests")
        .or_else(|| fields.get("pullRequests"))
        .and_then(Value::as_array)
    {
        for item in arr {
            if let Some(url) = item
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let status = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("open")
                    .to_string();
                if seen.insert(url.to_string()) {
                    out.push(NormalizedPr {
                        url: url.to_string(),
                        status,
                    });
                }
            }
        }
    }
    for (key, val) in fields {
        if !key.starts_with("prLink:") {
            continue;
        }
        let kind = val.get("k").and_then(Value::as_str);
        if kind == Some("u") {
            continue;
        }
        if let Some(url) = key
            .strip_prefix("prLink:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && seen.insert(url.to_string())
        {
            let status = val
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("open")
                .to_string();
            out.push(NormalizedPr {
                url: url.to_string(),
                status,
            });
        }
    }
    out
}

pub(super) fn normalize_meta_from_fields(
    session_id: &str,
    fields: &serde_json::Map<String, Value>,
    default_now_ms: i64,
) -> NormalizedSessionMeta {
    let created_at_ms = parse_timestamp_ms(fields.get("createdAt")).unwrap_or(default_now_ms);
    let last_activity_ms = parse_timestamp_ms(fields.get("lastMessageAt"))
        .or_else(|| parse_timestamp_ms(fields.get("lastRunningSeen")))
        .or_else(|| parse_timestamp_ms(fields.get("lastActivityAt")))
        .unwrap_or(created_at_ms);
    let is_archived = fields
        .get("isArchived")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || fields
            .get("status")
            .and_then(|s| s.get("type").or(Some(s)))
            .and_then(Value::as_str)
            == Some("archived");
    let explicit_owner = non_empty_str(fields, "userId")
        .filter(|uid| *uid != "local-host")
        .or_else(|| non_empty_str(fields, "ownerUserId").filter(|uid| *uid != "local-host"))
        .map(ToOwned::to_owned);
    let has_explicit_owner = explicit_owner.is_some();
    let owner_user_id = explicit_owner.unwrap_or_else(|| "local-host".to_string());
    let machine_id = non_empty_str(fields, "machineId").unwrap_or("").to_string();
    let parent_conversation_id = match fields.get("parentConversationId") {
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if !s.trim().is_empty() => Some(Some(s.trim().to_string())),
        _ => None,
    };
    let mut steer_turn_statuses = BTreeMap::new();
    if let Some(obj) = fields.get("steerTurnStatuses").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                steer_turn_statuses.insert(k.clone(), s.to_string());
            }
        }
    }
    let mut retired_user_turns = BTreeSet::new();
    for key in ["missingHistoryUserMsgIds", "missingHistoryUserTurns"] {
        if let Some(obj) = fields.get(key).and_then(Value::as_object) {
            for (id, value) in obj {
                if value.as_bool() == Some(true) {
                    retired_user_turns.insert(id.clone());
                }
            }
        }
    }
    for key in [
        "lastMissingHistoryUserMsgId",
        "missingHistoryUserTurnId",
        "settledActivationUserMsgId",
    ] {
        if let Some(id) = non_empty_str(fields, key) {
            retired_user_turns.insert(id.to_owned());
        }
    }

    NormalizedSessionMeta {
        id: session_id.to_string(),
        title: non_empty_str(fields, "title").map(ToOwned::to_owned),
        created_at_ms,
        last_activity_ms,
        archived: is_archived,
        owner_user_id,
        has_explicit_owner,
        machine_id,
        agent_config_id: non_empty_str(fields, "agentConfigId").map(ToOwned::to_owned),
        agent_role_id: non_empty_str(fields, "agentRoleId").map(ToOwned::to_owned),
        opened_by_session_id: non_empty_str(fields, "openedBySessionId").map(ToOwned::to_owned),
        opened_by_root_session_id: non_empty_str(fields, "openedByRootSessionId")
            .map(ToOwned::to_owned),
        parent_session_id: non_empty_str(fields, "parentSessionId").map(ToOwned::to_owned),
        parent_conversation_id,
        child_session_placement: non_empty_str(fields, "childSessionPlacement")
            .map(ToOwned::to_owned),
        settled_at_ms: parse_timestamp_ms(fields.get("settledAt")),
        execution_context: summarize_project_ref(fields.get("project")),
        branch: non_empty_str(fields, "branchName")
            .or_else(|| non_empty_str(fields, "baseBranch"))
            .map(ToOwned::to_owned),
        pull_requests: parse_pull_requests(fields),
        config_options: fields
            .get("configOptions")
            .and_then(Value::as_array)
            .cloned(),
        queue_pending: fields
            .get("queuedCount")
            .and_then(Value::as_u64)
            .is_some_and(|count| count > 0),
        queue_updated: fields
            .get("messageQueueUpdatedAt")
            .is_some_and(Value::is_number),
        history_backend: non_empty_str(fields, "historyBackend").map(ToOwned::to_owned),
        latest_user_msg_id: non_empty_str(fields, "latestUserMsgId").map(ToOwned::to_owned),
        last_handled_user_msg_id: non_empty_str(fields, "lastHandledUserMsgId")
            .map(ToOwned::to_owned),
        processing_user_msg_id: non_empty_str(fields, "processingUserMsgId").map(ToOwned::to_owned),
        steer_turn_statuses,
        retired_user_turns,
    }
}

pub(super) fn is_contained_session(
    meta: &NormalizedSessionMeta,
    parent: Option<&NormalizedSessionMeta>,
) -> bool {
    meta.parent_session_id.is_some()
        && parent.is_some()
        && meta.child_session_placement.as_deref() != Some("side-panel")
}

pub(super) fn resolve_logical_parent_id(meta: &NormalizedSessionMeta) -> Option<String> {
    if meta.parent_session_id.is_some() {
        return None;
    }
    match &meta.parent_conversation_id {
        Some(Some(id)) => Some(id.clone()),
        Some(None) => None,
        None => meta.opened_by_session_id.clone(),
    }
}

pub(super) fn resolve_root_conversation_id(
    session_id: &str,
    by_id: &BTreeMap<String, NormalizedSessionMeta>,
) -> Option<String> {
    let mut cur = session_id.to_string();
    let mut visited = BTreeSet::new();
    while visited.insert(cur.clone()) {
        let meta = by_id.get(&cur)?;
        let Some(parent_id) = meta.parent_session_id.as_deref() else {
            return Some(cur);
        };
        let Some(parent) = by_id.get(parent_id) else {
            return Some(cur);
        };
        if !is_contained_session(meta, Some(parent)) {
            return Some(cur);
        }
        cur = parent_id.to_string();
    }
    None
}

/// Roost may still show a pending user row after the paired assistant finished.
/// Only retire exact IDs: a newer activation can arrive before its history.
pub(super) fn retired_turn_ids<'a>(
    meta: &'a NormalizedSessionMeta,
    entries: &'a [Value],
) -> BTreeSet<&'a str> {
    let mut ids: BTreeSet<_> = meta.retired_user_turns.iter().map(String::as_str).collect();
    ids.extend(meta.last_handled_user_msg_id.as_deref());
    for entry in entries {
        let id = match entry["role"].as_str() {
            Some("user")
                if entry["status"]
                    .as_str()
                    .is_some_and(is_terminal_turn_status) =>
            {
                entry["id"].as_str()
            }
            Some("assistant") if assistant_finished(entry) => entry["userTurnId"].as_str(),
            _ => None,
        };
        ids.extend(id);
    }
    ids
}

pub(super) fn has_pending_user_turn_activation(
    meta: &NormalizedSessionMeta,
    retired: &BTreeSet<&str>,
) -> bool {
    meta.latest_user_msg_id
        .as_deref()
        .is_some_and(|id| !retired.contains(id))
        || meta
            .steer_turn_statuses
            .iter()
            .any(|(id, status)| status == "pending" && !retired.contains(id.as_str()))
}

pub(super) fn parse_github_pr_url(raw: &str) -> Option<(String, u64)> {
    let trimmed = raw.trim();
    let without_query = trimmed.split(['?', '#']).next()?;
    let after_scheme = without_query
        .strip_prefix("https://")
        .or_else(|| without_query.strip_prefix("http://"))?;
    let mut parts = after_scheme.split('/');
    let host = parts.next()?.to_ascii_lowercase();
    if host != "github.com" && host != "www.github.com" {
        return None;
    }
    let owner = parts.next().filter(|s| !s.is_empty())?;
    let repo = parts.next().filter(|s| !s.is_empty())?;
    let kind = parts.next()?;
    if kind != "pull" {
        return None;
    }
    let num_str = parts.next()?;
    let pr_number = num_str.parse::<u64>().ok().filter(|n| *n > 0)?;
    Some((format!("{owner}/{repo}"), pr_number))
}

pub(super) fn matches_execution_context(
    meta: &NormalizedSessionMeta,
    filter: &McpExecutionContextFilter,
) -> bool {
    let kind = meta.execution_context.get("kind").and_then(Value::as_str);
    match filter {
        McpExecutionContextFilter::Chat => kind == Some("chat"),
        McpExecutionContextFilter::Github { repo } => {
            kind == Some("github")
                && meta.execution_context.get("repo").and_then(Value::as_str) == Some(repo.as_str())
        }
        McpExecutionContextFilter::Local { project_id } => {
            kind == Some("local")
                && meta
                    .execution_context
                    .get("projectId")
                    .and_then(Value::as_str)
                    == Some(project_id.as_str())
        }
    }
}

pub(super) fn matches_pull_request(
    meta: &NormalizedSessionMeta,
    filter: &McpPullRequestFilter,
) -> bool {
    let prs = &meta.pull_requests;
    if filter.exists == Some(false) {
        return prs.is_empty();
    }
    if filter.url.is_some() || filter.number.is_some() {
        let wanted = filter.url.as_deref().and_then(parse_github_pr_url);
        if filter.url.is_some() && wanted.is_none() {
            return false;
        }
        let matched = prs.iter().any(|pr| {
            let Some((repo_full, pr_num)) = parse_github_pr_url(&pr.url) else {
                return false;
            };
            let url_ok = wanted.as_ref().is_none_or(|(w_repo, w_num)| {
                pr_num == *w_num && repo_full.eq_ignore_ascii_case(w_repo)
            });
            let num_ok = filter.number.is_none_or(|n| pr_num == n);
            url_ok && num_ok
        });
        if !matched {
            return false;
        }
    }
    if filter.exists == Some(true) && prs.is_empty() {
        return false;
    }
    if filter.state.is_some() || filter.draft.is_some() {
        return prs.iter().any(|pr| {
            let draft = pr.status == "draft";
            let state = if draft { "open" } else { pr.status.as_str() };
            filter.state.as_deref().is_none_or(|s| s == state)
                && filter.draft.is_none_or(|d| d == draft)
        });
    }
    true
}

fn unwrap_markdown_link(raw: &str) -> &str {
    let Some(after_open) = raw.strip_prefix('[') else {
        return raw;
    };
    let bytes = after_open.as_bytes();
    let mut i = 0;
    let mut close_bracket = None;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'[' => return raw,
            b']' => {
                close_bracket = Some(i);
                break;
            }
            _ => i += 1,
        }
    }
    let Some(idx) = close_bracket else {
        return raw;
    };
    let rest = &after_open[idx + 1..];
    let Some(inner) = rest.strip_prefix('(').and_then(|s| s.strip_suffix(')')) else {
        return raw;
    };
    if inner.is_empty()
        || inner
            .chars()
            .any(|c| c == '(' || c == ')' || c.is_whitespace())
    {
        return raw;
    }
    inner
}

pub(super) fn normalize_mcp_session_reference(
    raw: Option<&str>,
    current_workspace_id: &str,
    current_session_id: &str,
) -> Result<String, McpStructuredError> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(current_session_id.to_string());
    };
    if trimmed == "current" {
        if current_session_id.trim().is_empty() {
            return Err(McpStructuredError::new(
                "INVALID_INPUT",
                "current session reference requires an invoking session context",
                false,
            ));
        }
        return Ok(current_session_id.to_string());
    }
    let cand = unwrap_markdown_link(trimmed);
    if let Some(rest) = cand
        .strip_prefix("lody://session/")
        .or_else(|| cand.strip_prefix("session://"))
    {
        let (path_part, query_part) = match rest.split_once('?') {
            Some((p, q)) => (p, Some(q)),
            None => (rest, None),
        };
        let target_id = path_part.trim().trim_end_matches('/');
        if target_id.is_empty() || target_id.contains('/') {
            return Err(McpStructuredError::new(
                "INVALID_INPUT",
                format!("Invalid session URI: {trimmed}"),
                false,
            ));
        }
        if let Some(q) = query_part {
            for pair in q.split('&') {
                if let Some((k, v)) = pair.split_once('=') {
                    if k == "tab" && !v.is_empty() {
                        return Err(McpStructuredError::new(
                            "INVALID_INPUT",
                            "Use the child session ID directly for MCP requests",
                            false,
                        ));
                    }
                    if k == "workspace" && !v.is_empty() && v != current_workspace_id {
                        return Err(McpStructuredError::new(
                            "INVALID_INPUT",
                            format!(
                                "Session URI workspace '{v}' does not match active workspace '{current_workspace_id}'"
                            ),
                            false,
                        ));
                    }
                }
            }
        }
        return Ok(target_id.to_string());
    }
    Ok(cand.to_string())
}

fn is_terminal_turn_status(status: &str) -> bool {
    matches!(
        status,
        "completed"
            | "error"
            | "failed"
            | "cancelled"
            | "canceled"
            | "interrupted"
            | "aborted"
            | "done"
            | "handled"
    )
}

fn assistant_finished(entry: &Value) -> bool {
    entry["finished"].as_bool() == Some(true)
        || entry["endedAt"].is_number()
        || entry["endedAt"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty())
        || entry["status"]
            .as_str()
            .is_some_and(is_terminal_turn_status)
}

pub(super) fn resolve_active_assistant_turn_id(entries: &[Value]) -> Option<String> {
    let mut latest_user_status: BTreeMap<&str, &str> = BTreeMap::new();
    for entry in entries {
        if entry.get("role").and_then(Value::as_str) == Some("user")
            && let Some(uid) = entry
                .get("id")
                .or_else(|| entry.get("lodyTurnId"))
                .and_then(Value::as_str)
        {
            latest_user_status.insert(
                uid,
                entry.get("status").and_then(Value::as_str).unwrap_or(""),
            );
        }
    }
    for entry in entries.iter().rev() {
        let role = entry.get("role").and_then(Value::as_str);
        if role == Some("system")
            && entry
                .get("items")
                .and_then(Value::as_array)
                .is_some_and(|items| {
                    items.iter().any(|i| {
                        i.get("type").and_then(Value::as_str) == Some("system_notice")
                            && i.get("name").and_then(Value::as_str) == Some("chat_failed")
                    })
                })
        {
            return None;
        }
        if role == Some("user") {
            let user_status = entry.get("status").and_then(Value::as_str).unwrap_or("");
            if is_terminal_turn_status(user_status) {
                return None;
            }
            continue;
        }
        if role != Some("assistant") {
            continue;
        }
        let paired_terminal = entry
            .get("userTurnId")
            .and_then(Value::as_str)
            .and_then(|uid| latest_user_status.get(uid).copied())
            .is_some_and(is_terminal_turn_status);
        if assistant_finished(entry) || paired_terminal {
            return None;
        }
        return entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
    }
    None
}

// Notices come from a shared document. Only project known, credential-free diagnostics.
pub(super) fn github_checkout_failure_detail(message: &str) -> Option<&'static str> {
    if message.contains("GitHub access denied") {
        Some("GitHub access denied. Check the workspace GitHub App and repository access.")
    } else if message.contains("GitHub repository credential unavailable") {
        Some(
            "GitHub repository credential unavailable. Check the workspace GitHub connection and retry.",
        )
    } else if message.contains("GitHub git clone failed") {
        Some("GitHub clone failed. Check repository access and network connectivity.")
    } else if message.contains("GitHub git fetch failed")
        || message.contains("GitHub git ls-remote failed")
    {
        Some("GitHub fetch failed. Check repository access and network connectivity.")
    } else {
        None
    }
}

pub(super) fn classify_failure_reason(reason: Option<&str>, message: Option<&str>) -> &'static str {
    let lower_reason = reason.unwrap_or("").to_ascii_lowercase();
    let lower_msg = message.unwrap_or("").to_ascii_lowercase();
    let combined = format!("{lower_reason} {lower_msg}");
    if lower_msg.contains("github access denied") {
        "permission_denied"
    } else if combined.contains("usage_limit")
        || combined.contains("rate_limit")
        || combined.contains("rate limit")
        || combined.contains("hit your")
        || combined.contains("quota")
        || combined.contains("429")
    {
        "usage_limit"
    } else if combined.contains("context_overflow")
        || combined.contains("context length")
        || combined.contains("maximum context")
        || combined.contains("too many tokens")
    {
        "context_overflow"
    } else if combined.contains("permission_denied") || combined.contains("permission denied") {
        "permission_denied"
    } else if combined.contains("cancelled") || combined.contains("canceled") {
        "cancelled"
    } else if combined.contains("agent_crash")
        || combined.contains("crashed")
        || combined.contains("turn_pre_prompt_failed")
    {
        "agent_crash"
    } else if combined.contains("model_error")
        || combined.contains("model")
        || combined.contains("acp_upstream")
        || combined.contains("upstream")
    {
        "model_error"
    } else {
        "unknown"
    }
}

pub(super) struct ChatFailureNotice {
    pub(super) reason: Option<String>,
    pub(super) message: Option<String>,
    pub(super) at: Option<String>,
    pub(super) reset_at: Option<String>,
}

pub(super) fn extract_chat_failure_notice(notices: &[&Value]) -> Option<ChatFailureNotice> {
    for entry in notices.iter().rev() {
        if entry.get("role").and_then(Value::as_str) != Some("system") {
            continue;
        }
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            if item.get("type").and_then(Value::as_str) != Some("system_notice")
                || item.get("name").and_then(Value::as_str) != Some("chat_failed")
            {
                continue;
            }
            let meta = item.get("meta").unwrap_or(&Value::Null);
            let reason = meta
                .get("reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let message = meta
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let at = entry
                .get("timestamp")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let explicit_reset = meta
                .get("resetAt")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let reset_at = explicit_reset.or_else(|| {
                meta.get("resetAtEpochSeconds")
                    .and_then(Value::as_i64)
                    .filter(|secs| *secs > 0)
                    .and_then(|secs| {
                        DateTime::<Utc>::from_timestamp(secs, 0)
                            .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
                    })
            });
            return Some(ChatFailureNotice {
                reason,
                message,
                at,
                reset_at,
            });
        }
    }
    None
}

pub(super) fn read_last_turn_failure(entries: &[Value], now_ms: i64) -> Option<Value> {
    let start = entries.len().saturating_sub(FAILURE_DIRECTORY_SCAN_ROWS);
    for idx in (start..entries.len()).rev() {
        let entry = &entries[idx];
        if entry.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "failed" {
            return None;
        }
        let user_turn_id = entry
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let turn_ts = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format_iso_millis(now_ms));
        let end = entries.len().min(idx + FAILURE_NOTICE_SCAN_ROWS);
        let mut assistant_turn_id: Option<String> = None;
        let mut notices = Vec::new();
        for next in &entries[idx + 1..end] {
            let role = next.get("role").and_then(Value::as_str);
            if role == Some("user") {
                break;
            }
            if role == Some("assistant")
                && next.get("userTurnId").and_then(Value::as_str) == Some(user_turn_id.as_str())
            {
                assistant_turn_id = next
                    .get("id")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
            }
            if role == Some("system") {
                notices.push(next);
            }
        }
        let notice = extract_chat_failure_notice(&notices);
        let (reason, detail, at, reset_at) = match notice {
            Some(ChatFailureNotice {
                reason: r,
                message: msg,
                at: notice_at,
                reset_at: reset,
            }) => {
                let norm_reason = classify_failure_reason(r.as_deref(), msg.as_deref());
                let bounded_detail = msg.map(|m| {
                    if m.chars().count() > 500 {
                        m.chars().take(500).collect()
                    } else {
                        m
                    }
                });
                (
                    norm_reason,
                    bounded_detail,
                    notice_at.unwrap_or_else(|| turn_ts.clone()),
                    if norm_reason == "usage_limit" {
                        reset
                    } else {
                        None
                    },
                )
            }
            None => ("unknown", None, turn_ts.clone(), None),
        };
        let mut obj = serde_json::Map::new();
        obj.insert("reason".to_string(), json!(reason));
        if let Some(d) = detail {
            obj.insert("detail".to_string(), json!(d));
        }
        obj.insert("at".to_string(), json!(at));
        if let Some(r) = reset_at {
            obj.insert("resetAt".to_string(), json!(r));
        }
        obj.insert("turnId".to_string(), json!(user_turn_id));
        if let Some(aid) = assistant_turn_id {
            obj.insert("assistantTurnId".to_string(), json!(aid));
        }
        return Some(Value::Object(obj));
    }
    None
}

pub(super) fn turn_record_to_raw_entries(rec: &HistoryTurnRecord, default_ts: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let user_status = match rec.outcome {
        None => "pending",
        Some(TurnTerminalOutcome::Finished) => "handled",
        Some(TurnTerminalOutcome::Canceled) => "canceled",
        Some(TurnTerminalOutcome::Failed) => "failed",
    };
    let mut user_obj = serde_json::Map::new();
    user_obj.insert("id".to_string(), json!(rec.turn_id.0));
    user_obj.insert("role".to_string(), json!("user"));
    user_obj.insert("status".to_string(), json!(user_status));
    user_obj.insert("timestamp".to_string(), json!(default_ts));
    if let Some(uid) = &rec.author_user_id {
        user_obj.insert("userId".to_string(), json!(uid.0));
        user_obj.insert(
            "author".to_string(),
            json!({ "kind": "user", "userId": uid.0 }),
        );
    }
    user_obj.insert(
        "items".to_string(),
        json!([{ "type": "text", "text": rec.user_prompt }]),
    );
    out.push(Value::Object(user_obj));

    if !rec.assistant_blocks.is_empty()
        || matches!(rec.outcome, Some(TurnTerminalOutcome::Finished))
    {
        let items: Vec<Value> = rec
            .assistant_blocks
            .iter()
            .filter_map(|block| match block {
                HistoryBlock::Text { text } => Some(json!({ "type": "text", "text": text })),
                HistoryBlock::ToolCall {
                    tool_call_id,
                    title,
                    status,
                    ..
                } => Some(json!({
                    "type": "tool_call",
                    "toolCallId": tool_call_id,
                    "title": title,
                    "status": status,
                })),
                HistoryBlock::PermissionRequest { .. } => None,
            })
            .collect();
        let mut asst_obj = serde_json::Map::new();
        asst_obj.insert(
            "id".to_string(),
            json!(format!("assistant:{}", rec.turn_id.0)),
        );
        asst_obj.insert("userTurnId".to_string(), json!(rec.turn_id.0));
        asst_obj.insert("role".to_string(), json!("assistant"));
        asst_obj.insert("timestamp".to_string(), json!(default_ts));
        asst_obj.insert("finished".to_string(), json!(rec.outcome.is_some()));
        asst_obj.insert("items".to_string(), Value::Array(items));
        out.push(Value::Object(asst_obj));
    }
    out
}

pub(super) fn normalize_raw_history_entries(
    raw_entries: Vec<Value>,
    default_ts: &str,
) -> Vec<Value> {
    let mut out = Vec::with_capacity(raw_entries.len());
    for raw in raw_entries {
        if raw.get("role").and_then(Value::as_str).is_some() {
            out.push(raw);
            continue;
        }
        if let Some(turn_id) = raw
            .get("lodyTurnId")
            .or_else(|| raw.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let author_user_id = raw
                .get("authorUserId")
                .and_then(Value::as_str)
                .map(|s| UserId(s.to_string()));
            let user_prompt = raw
                .get("userPrompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let assistant_blocks: Vec<HistoryBlock> = raw
                .get("assistantBlocks")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            let outcome: Option<TurnTerminalOutcome> = raw
                .get("outcome")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or(None);
            let rec = HistoryTurnRecord {
                turn_id: TurnId(turn_id.to_string()),
                author_user_id,
                user_prompt,
                assistant_blocks,
                outcome,
            };
            out.extend(turn_record_to_raw_entries(&rec, default_ts));
        }
    }
    out
}

pub(super) fn format_operation_completion_summary(item: &Value) -> Option<String> {
    let op_id = item.get("operationId").and_then(Value::as_str)?;
    let op_kind = item
        .get("operationKind")
        .and_then(Value::as_str)
        .unwrap_or("operation");
    let completion = item.get("completion")?;
    let comp_type = completion
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("completed");
    let items = completion
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut targets = Vec::new();
    for entry in items {
        if targets.len() >= 5 {
            break;
        }
        if let Some(sid) = entry
            .get("target")
            .and_then(|t| t.get("sessionId"))
            .and_then(Value::as_str)
        {
            if let Some(label) = entry.get("label").and_then(Value::as_str) {
                targets.push(format!("{label}({sid})"));
            } else {
                targets.push(sid.to_string());
            }
        }
    }
    let mut counts = BTreeMap::new();
    for entry in items {
        if let Some(status) = entry.get("status").and_then(Value::as_str) {
            *counts.entry(status).or_insert(0usize) += 1;
        }
    }
    let counts_str = if counts.is_empty() {
        String::new()
    } else {
        let joined: Vec<String> = counts
            .into_iter()
            .map(|(k, v)| format!("{v} {k}"))
            .collect();
        format!(" ({})", joined.join(", "))
    };
    let target_suffix = if targets.is_empty() {
        String::new()
    } else {
        let more = if items.len() > targets.len() {
            format!(", +{} more", items.len() - targets.len())
        } else {
            String::new()
        };
        format!("; targets: {}{more}", targets.join(", "))
    };
    Some(format!(
        "[operation_completion {op_id} ({op_kind}): {comp_type}{counts_str}{target_suffix}]"
    ))
}

pub(super) fn format_visible_transcript_item(
    item: &Value,
    summarize_completions: bool,
) -> Option<String> {
    let item_type = item.get("type").and_then(Value::as_str)?;
    match item_type {
        "text" => item
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        "image" => {
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            Some(match name {
                Some(n) => format!("[image: {n}]"),
                None => "[image]".to_string(),
            })
        }
        "image_group" => {
            let images = item.get("images").and_then(Value::as_array)?;
            let parts: Vec<String> = images
                .iter()
                .map(|img| {
                    let name = img
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    match name {
                        Some(n) => format!("[image: {n}]"),
                        None => "[image]".to_string(),
                    }
                })
                .collect();
            let joined = parts.join("\n\n").trim().to_string();
            (!joined.is_empty()).then_some(joined)
        }
        "operation_completion" => {
            if summarize_completions {
                format_operation_completion_summary(item)
            } else {
                serde_json::to_string(item).ok()
            }
        }
        _ => None,
    }
}

pub(super) fn extract_transcript_text(
    entry: &Value,
    summarize_completions: bool,
) -> Option<String> {
    let role = entry.get("role").and_then(Value::as_str)?;
    if !matches!(role, "user" | "assistant" | "system") {
        return None;
    }
    let items = entry
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if role == "system"
        && !items
            .iter()
            .any(|it| it.get("type").and_then(Value::as_str) == Some("operation_completion"))
    {
        return None;
    }
    if role == "assistant" {
        let mut last_visible: Option<String> = None;
        for item in items {
            if let Some(vis) = format_visible_transcript_item(item, summarize_completions) {
                last_visible = Some(vis);
            }
        }
        return last_visible;
    }
    let parts: Vec<String> = items
        .iter()
        .filter_map(|item| format_visible_transcript_item(item, summarize_completions))
        .collect();
    let joined = parts.join("\n\n").trim().to_string();
    if !joined.is_empty() {
        return Some(joined);
    }
    if role == "user"
        && let Some(prompt) = entry
            .pointer("/inputConfig/prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return Some(prompt.to_string());
    }
    None
}

/// The existing reader already holds these raw rows. Avoid building copies of
/// earlier message bodies just to count them. Complex rows use the same
/// formatter as the page so hidden system and tool-only rows never count.
pub(super) fn visible_transcript_count(rows: &[Value]) -> usize {
    rows.iter()
        .filter(|entry| {
            if matches!(
                entry.get("role").and_then(Value::as_str),
                Some("user" | "assistant")
            ) && entry
                .get("items")
                .and_then(Value::as_array)
                .is_some_and(|items| {
                    items.iter().any(|item| {
                        item.get("type").and_then(Value::as_str) == Some("text")
                            && item
                                .get("text")
                                .and_then(Value::as_str)
                                .is_some_and(|text| !text.trim().is_empty())
                    })
                })
            {
                return true;
            }
            extract_transcript_text(entry, true).is_some()
        })
        .count()
}

pub(super) fn assistant_output_text(entry: &Value) -> Option<String> {
    let items = entry.get("items").and_then(Value::as_array)?;
    let parts: Vec<&str> = items
        .iter()
        .filter(|it| it.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|it| it.get("text").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

pub(super) fn compact_history_author(author: &Value, session_id: &str) -> Value {
    let Some(obj) = author.as_object() else {
        return author.clone();
    };
    let non_empty_field = |key| {
        obj.get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
    };
    let mut out = serde_json::Map::new();
    if let Some(kind) = obj.get("kind") {
        out.insert("kind".to_string(), kind.clone());
    }
    if let Some(name) = non_empty_field("name") {
        out.insert("name".to_string(), json!(name));
    }
    if let Some(role) = obj
        .get("role")
        .and_then(|r| r.get("name"))
        .and_then(Value::as_str)
        .filter(|role| !role.is_empty())
    {
        out.insert("role".to_string(), json!(role));
    }
    if let Some(model) = obj
        .get("model")
        .and_then(Value::as_object)
        .and_then(|model| {
            model
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| model.get("id").and_then(Value::as_str))
        })
        .filter(|model| !model.is_empty())
    {
        out.insert("model".to_string(), json!(model));
    }
    if obj.get("kind").and_then(Value::as_str) == Some("external") {
        for key in ["source", "label", "artifact"] {
            if let Some(v) = non_empty_field(key) {
                out.insert(key.to_string(), json!(v));
            }
        }
    }
    if let Some(source) = non_empty_field("sessionId")
        && source != session_id
    {
        out.insert("sessionId".to_string(), json!(source));
        if let Some(tid) = non_empty_field("turnId") {
            out.insert("turnId".to_string(), json!(tid));
        }
    }
    Value::Object(out)
}

pub(super) fn estimate_text_tokens(text: &str) -> usize {
    let mut cjk = 0usize;
    let mut ascii_alpha = 0usize;
    let mut ascii_digit = 0usize;
    let mut ascii_punct = 0usize;
    let mut ws = 0usize;
    let mut nl = 0usize;
    let mut other = 0usize;
    let mut alnum_run = 0usize;
    let mut long_run_extra = 0.0f64;

    for ch in text.chars() {
        if ch.is_ascii() {
            let b = ch as u8;
            if b.is_ascii_alphabetic() || b == b'_' {
                ascii_alpha += 1;
                alnum_run += 1;
                if alnum_run > 14 {
                    long_run_extra += 0.25;
                }
            } else if b.is_ascii_digit() {
                ascii_digit += 1;
                alnum_run += 1;
                if alnum_run > 8 {
                    long_run_extra += 0.2;
                }
            } else {
                alnum_run = 0;
                if b == b' ' || b == b'\t' {
                    ws += 1;
                } else if b == b'\n' || b == b'\r' {
                    nl += 1;
                } else {
                    ascii_punct += 1;
                }
            }
            continue;
        }
        alnum_run = 0;
        let cp = ch as u32;
        if (0x4e00..=0x9fff).contains(&cp)
            || (0x3400..=0x4dbf).contains(&cp)
            || (0x3000..=0x30ff).contains(&cp)
            || (0xff00..=0xffef).contains(&cp)
            || (0xac00..=0xd7af).contains(&cp)
            || (0x20000..=0x3ffff).contains(&cp)
        {
            cjk += 1;
        } else {
            other += 1;
        }
    }

    let est = (cjk as f64) * 1.05
        + (ascii_alpha as f64) * 0.21
        + (ascii_digit as f64) * 0.42
        + (ascii_punct as f64) * 0.72
        + (ws as f64) * 0.14
        + (nl as f64) * 0.65
        + (other as f64) * 0.9
        + long_run_extra;
    est.ceil() as usize
}

pub(super) fn fit_head_tail_chars<F>(chars: &[char], sep: &str, mut fits: F) -> (String, usize)
where
    F: FnMut(&str) -> bool,
{
    let total = chars.len();
    if total == 0 {
        return (String::new(), 0);
    }
    let mut low = 0usize;
    let mut high = total;
    let mut best = (String::new(), 0usize);
    while low <= high {
        let mid = low + (high - low) / 2;
        let head_len = mid.div_ceil(2);
        let tail_len = mid / 2;
        let mut candidate = String::new();
        for ch in &chars[..head_len] {
            candidate.push(*ch);
        }
        if head_len + tail_len < total {
            candidate.push_str(sep);
        }
        if tail_len > 0 {
            for ch in &chars[total - tail_len..] {
                candidate.push(*ch);
            }
        }
        if fits(&candidate) {
            let kept_bytes: usize = chars[..head_len]
                .iter()
                .chain(&chars[total - tail_len..])
                .map(|c| c.len_utf8())
                .sum();
            best = (candidate, kept_bytes);
            low = mid + 1;
        } else if mid == 0 {
            break;
        } else {
            high = mid - 1;
        }
    }
    best
}

pub(super) fn format_compact_author(author: Option<&Value>) -> Option<String> {
    let obj = author?.as_object()?;
    let mut parts = Vec::new();
    for key in ["role", "name", "model"] {
        if let Some(s) = obj.get(key).and_then(Value::as_str) {
            parts.push(s.to_string());
        }
    }
    if let Some(sid) = obj.get("sessionId").and_then(Value::as_str) {
        parts.push(format!("from:{sid}"));
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" / "))
    }
}

pub(super) fn format_compact_entry(entry: &Value) -> String {
    let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
    let role = entry.get("role").and_then(Value::as_str).unwrap_or("");
    let ts = entry.get("timestamp").and_then(Value::as_str).unwrap_or("");
    let completed = entry.get("completedAt").and_then(Value::as_str);
    let time_range = match completed {
        Some(c) if c != ts => format!("{ts}..{c}"),
        _ => ts.to_string(),
    };
    let text = entry.get("text").and_then(Value::as_str).unwrap_or("");
    let author = format_compact_author(entry.get("author"));
    let mut flags = Vec::new();
    if entry.get("isError").and_then(Value::as_bool) == Some(true) {
        match entry.get("errorReason").and_then(Value::as_str) {
            Some(reason) => flags.push(format!("error:{reason}")),
            None => flags.push("error".to_string()),
        }
    }
    if entry.get("truncated").and_then(Value::as_bool) == Some(true) {
        let len = text.chars().count();
        if let Some(orig) = entry.get("originalChars").and_then(Value::as_u64) {
            flags.push(format!("truncated:{len}/{orig} chars"));
        } else {
            flags.push(format!("truncated:{len} chars"));
        }
    }
    if let Some(offset) = entry.get("offset").and_then(Value::as_u64) {
        let total = entry.get("totalChars").and_then(Value::as_u64).unwrap_or(0);
        let next = entry
            .get("nextOffset")
            .and_then(Value::as_u64)
            .map(|n| format!(" nextOffset={n}"))
            .unwrap_or_default();
        flags.push(format!("offset={offset}/{total}{next}"));
    }
    let mut header_parts = vec![format!("[{id}]"), role.to_string()];
    if let Some(a) = author {
        header_parts.push(format!("({a})"));
    }
    header_parts.push(time_range);
    if !flags.is_empty() {
        header_parts.push(format!("[{}]", flags.join(", ")));
    }
    let detail = entry
        .get("errorDetail")
        .and_then(Value::as_str)
        .map(|s| format!("\n{s}"))
        .unwrap_or_default();
    format!("--- {} ---\n{text}{detail}", header_parts.join(" "))
}

pub(super) fn format_session_history_compact(payload: &Value) -> String {
    let session_id = payload
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut header_lines = vec![format!("sessionId: {session_id}")];
    if let Some(item) = payload.get("item") {
        return format!(
            "{}\n\n{}",
            header_lines.join("\n"),
            format_compact_entry(item)
        );
    }
    if let Some(next_cursor) = payload.get("nextCursor").and_then(Value::as_str) {
        header_lines.push(format!("nextCursor: {next_cursor}"));
    }
    let items = payload
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if items.is_empty() {
        format!("{}\n(no entries)", header_lines.join("\n"))
    } else {
        let body: Vec<String> = items.iter().map(format_compact_entry).collect();
        format!("{}\n\n{}", header_lines.join("\n"), body.join("\n\n"))
    }
}

pub(super) fn slug_of(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string()
}

pub(super) fn session_candidate_json(meta: &NormalizedSessionMeta) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("id".to_string(), json!(meta.id));
    if meta.id.len() > 12 {
        obj.insert(
            "shortId".to_string(),
            json!(meta.id.chars().take(8).collect::<String>()),
        );
    }
    if let Some(title) = &meta.title {
        obj.insert("title".to_string(), json!(title));
    }
    Value::Object(obj)
}

pub(super) fn is_hex_id(raw: &str) -> bool {
    raw.len() >= 8 && raw.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}
