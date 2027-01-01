//! Projects stored Lody Roost entries and legacy compact records into bounded Next messages.

use std::collections::{BTreeMap, BTreeSet};

use crate::js_text::js_trim;
use crate::roost_history::entry_business_id;
use lody_app_protocol::next::{
    AnchorStatus, BlockSubField, Coverage, Error, FieldTarget, Message, RangeRead, RangeResult,
    RangeStart, Reply, Revision, RowDetail, ScopeId, SessionFactsResult, SessionId, Sync, TurnId,
    TurnOrderResult, TurnOrdering, TurnSummaryDetail,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Maximum JSON-escaped length of a projected message body preview or streamed chunk.
pub const MAX_BODY_ESCAPED_BYTES: usize = 32 * 1024;
const MAX_SUMMARY_TARGETS: usize = 5;

/// Hash the complete visible row but keep just the requested UTF-8 window.
/// Separators and media labels participate in offsets and revisions exactly
/// like ordinary text. Only the returned slice is charged to the wire budget.
struct BodyStream {
    hasher: Sha256,
    has_any: bool,
    skip: Option<usize>,
    window: String,
    remaining: usize,
    truncated: bool,
}

impl BodyStream {
    fn begin_part(&mut self) {
        if self.has_any {
            self.push_raw("\n\n");
        }
        self.has_any = true;
    }

    fn push_part(&mut self, part: &str) {
        self.begin_part();
        self.push_raw(part);
    }

    fn push_raw(&mut self, part: &str) {
        self.hasher.update(part.as_bytes());
        if self.truncated {
            return;
        }
        let Some(skip) = self.skip else {
            return;
        };
        let n = skip.min(part.len());
        let Some(rest) = part.get(n..) else {
            // An offset into the middle of a code point cannot be resumed.
            self.skip = None;
            return;
        };
        self.skip = Some(skip - n);
        for ch in rest.chars() {
            let Some(remaining) = self.remaining.checked_sub(json_escaped_char_len(ch)) else {
                self.truncated = true;
                break;
            };
            self.remaining = remaining;
            self.window.push(ch);
        }
    }
}

pub fn project(entry: &Value) -> Vec<Message> {
    project_at_mode(entry, None, 0, MAX_BODY_ESCAPED_BYTES - 2, false)
}

/// Project every visible or non-text turn (including tool-only, thought-only,
/// permission-only, and plan-only assistant turns) into `RowDetail::Turn`.
pub fn project_turns(entry: &Value) -> Vec<Message> {
    project_at_mode(entry, None, 0, MAX_BODY_ESCAPED_BYTES - 2, true)
}

/// Stream one bounded UTF-8 body slice directly without buffering the full body.
pub fn body_chunk_for_range(
    entry: &Value,
    id: &str,
    version: Revision,
    offset: u64,
    max_bytes: u32,
) -> Result<(String, Option<RangeStart>), Error> {
    let skip = usize::try_from(offset).map_err(|_| Error::InvalidRequest)?;
    let budget = usize::try_from(max_bytes).map_err(|_| Error::InvalidRequest)?;
    if budget == 0 {
        return Err(Error::InvalidRequest);
    }
    let Some(row) = project_at_mode(entry, Some(id), skip, budget, true).pop() else {
        return Err(Error::InvalidRequest);
    };
    if !version_matches_entry(entry, id, row.version, version) {
        return Err(Error::Stale);
    }
    let truncated = matches!(
        row.detail.as_ref(),
        Some(RowDetail::Turn(summary)) if summary.truncated
    ) || matches!(
        row.detail,
        Some(RowDetail::Message {
            truncated: true,
            ..
        })
    );
    if truncated && row.body.is_empty() {
        return Err(Error::BudgetTooSmall);
    }
    let next = if truncated {
        let next_off = offset
            .checked_add(u64::try_from(row.body.len()).map_err(|_| Error::InvalidRequest)?)
            .ok_or(Error::InvalidRequest)?;
        Some(RangeStart::Offset(next_off))
    } else {
        None
    };
    Ok((row.body, next))
}

/// Build safe, allowlisted UTF-8 JSON/text for non-body `FieldTarget` variants.
pub fn extract_field_text(
    entry: &Value,
    id: &str,
    version: Revision,
    field: &FieldTarget,
) -> Result<String, Error> {
    let Some(row) = project_turns(entry).into_iter().find(|r| r.id.0 == id) else {
        return Err(Error::NotFound);
    };
    if !version_matches_entry(entry, id, row.version, version) {
        return Err(Error::Stale);
    }
    let value = match field {
        FieldTarget::Blocks => extract_safe_blocks(entry),
        FieldTarget::BlockDetail {
            item_index,
            sub_field,
        } => extract_block_detail(entry, *item_index as usize, *sub_field)?,
        FieldTarget::FileDiffs => extract_safe_file_diffs(entry),
        FieldTarget::Plan => extract_safe_plan(entry),
        FieldTarget::Assets => extract_safe_assets(entry),
        FieldTarget::SubagentRun { session_id, run_id } => {
            extract_safe_subagent_run(entry, &session_id.0, run_id)?
        }
        FieldTarget::UserInput => extract_safe_user_input(entry),
        FieldTarget::Body | FieldTarget::AssetBytes { .. } => {
            return Err(Error::InvalidRequest);
        }
    };
    serde_json::to_string(&value).map_err(|_| Error::InvalidRequest)
}

/// Summarize bounded session facts across a slice of Roost/Loro turn entries.
pub fn summarize_session_facts(
    session_id: &SessionId,
    entries: &[Value],
    newest_first: bool,
    sync: Sync,
    coverage: Coverage,
    coverage_reason: Option<String>,
) -> SessionFactsResult {
    const MAX_FACT_REFS: usize = 64;
    let iter: Box<dyn Iterator<Item = &Value>> = if newest_first {
        Box::new(entries.iter())
    } else {
        Box::new(entries.iter().rev())
    };
    let mut turn_count = 0u64;
    let mut last_turn_id = None;
    let mut last_user_turn_id = None;
    let mut active_turn_id = None;
    let mut latest_goal = None;
    let mut latest_proposed_plan = None;
    let mut pending_permission_ids = Vec::new();
    let mut scheduled_task_refs = Vec::new();
    let mut seen_perms = BTreeSet::new();
    let mut seen_tasks = BTreeSet::new();
    let mut edited_paths = BTreeSet::new();
    let mut unkeyed_diffs = 0u32;

    for entry in iter {
        for row in project_turns(entry) {
            turn_count = turn_count.saturating_add(1);
            if last_turn_id.is_none() {
                last_turn_id = Some(row.id.clone());
            }
            if let Some(RowDetail::Turn(summary)) = row.detail.as_ref() {
                if last_user_turn_id.is_none() && summary.role == "user" {
                    last_user_turn_id = Some(row.id.clone());
                }
                if active_turn_id.is_none() && summary.role == "assistant" && !summary.finished {
                    active_turn_id = Some(row.id.clone());
                }
            }
        }
        let items = entry_items_slice(entry);
        for item in items {
            let item_type = item
                .get("type")
                .or_else(|| item.get("kind"))
                .and_then(Value::as_str);
            match item_type {
                Some("goal") if latest_goal.is_none() => {
                    latest_goal = non_empty_trimmed(
                        item.get("objective")
                            .or_else(|| item.get("text"))
                            .or_else(|| item.get("goal")),
                    )
                    .map(ToOwned::to_owned);
                }
                Some("proposed_plan") if latest_proposed_plan.is_none() => {
                    latest_proposed_plan = non_empty_trimmed(
                        item.get("markdown")
                            .or_else(|| item.get("text"))
                            .or_else(|| item.get("plan"))
                            .or_else(|| item.get("summary")),
                    )
                    .map(ToOwned::to_owned);
                }
                Some("tool_call") => {
                    if is_pending_tool_call_permission(item)
                        && let Some(pid) = item.get("permissionRequest").and_then(|pr| {
                            non_empty_trimmed(pr.get("requestId").or_else(|| pr.get("id")))
                        })
                        && pending_permission_ids.len() < MAX_FACT_REFS
                        && seen_perms.insert(pid.to_owned())
                    {
                        pending_permission_ids.push(pid.to_owned());
                    }
                }
                Some("permission_request" | "permission") => {
                    if is_pending_permission(item)
                        && let Some(pid) =
                            non_empty_trimmed(item.get("id").or_else(|| item.get("requestId")))
                        && pending_permission_ids.len() < MAX_FACT_REFS
                        && seen_perms.insert(pid.to_owned())
                    {
                        pending_permission_ids.push(pid.to_owned());
                    }
                }
                Some("schedule" | "scheduled_task") => {
                    if let Some(tid) = non_empty_trimmed(
                        item.get("scheduleId")
                            .or_else(|| item.get("taskId"))
                            .or_else(|| item.get("id")),
                    ) && scheduled_task_refs.len() < MAX_FACT_REFS
                        && seen_tasks.insert(tid.to_owned())
                    {
                        scheduled_task_refs.push(tid.to_owned());
                    }
                }
                _ => {}
            }
        }
        if latest_goal.is_none() {
            latest_goal = non_empty_trimmed(
                entry
                    .pointer("/goal/objective")
                    .or_else(|| entry.pointer("/goal/text"))
                    .or_else(|| entry.get("goal")),
            )
            .map(ToOwned::to_owned);
        }
        for diff in entry_diffs_slice(entry) {
            if let Some(path) = non_empty_trimmed(diff.get("filePath").or_else(|| diff.get("path")))
            {
                edited_paths.insert(path.to_owned());
            } else {
                unkeyed_diffs = unkeyed_diffs.saturating_add(1);
            }
        }
    }

    let edited_file_count = u32::try_from(edited_paths.len())
        .unwrap_or(u32::MAX)
        .saturating_add(unkeyed_diffs);
    SessionFactsResult {
        session_id: session_id.clone(),
        turn_count,
        last_turn_id,
        last_user_turn_id,
        active_turn_id,
        latest_goal,
        latest_proposed_plan,
        pending_permission_ids,
        scheduled_task_refs,
        edited_file_count,
        sync,
        coverage,
        coverage_reason,
    }
}

/// Project both sides of an old compact turn or just the requested side.
/// A hidden-only entry has no visible message unless `turns_mode` is set.
fn project_at_mode(
    entry: &Value,
    only: Option<&str>,
    offset: usize,
    remaining_bytes: usize,
    turns_mode: bool,
) -> Vec<Message> {
    let Some(id) = entry_business_id(entry) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut emit = |id: &str, role: &str, turn: Option<&str>, legacy: bool| {
        if only.is_some_and(|wanted| wanted != id) {
            return;
        }
        let mut hasher = Sha256::new();
        for field in [id, role, turn.unwrap_or_default()] {
            hasher.update(field.as_bytes());
            hasher.update([0]);
        }
        let mut sink = BodyStream {
            hasher,
            has_any: false,
            skip: Some(offset),
            window: String::new(),
            remaining: remaining_bytes,
            truncated: false,
        };
        match (legacy, role) {
            (true, "user") => {
                if let Some(prompt) = non_empty_trimmed(entry.get("userPrompt")) {
                    sink.push_part(prompt);
                }
            }
            (true, _) => stream_legacy_assistant_body(entry, &mut sink),
            (false, _) => stream_standard_body(entry, role, &mut sink),
        }
        let skip_ok = sink.skip == Some(0) || (!sink.has_any && offset == 0);
        if (!turns_mode && !sink.has_any) || !skip_ok {
            return;
        }
        if turns_mode {
            hash_turn_structured_state(&mut sink.hasher, entry);
        }
        let digest = sink.hasher.finalize();
        let mut head = [0u8; 4];
        head.copy_from_slice(digest.get(..4).unwrap_or(&[0; 4]));
        let detail = if turns_mode {
            RowDetail::Turn(Box::new(build_turn_summary(
                entry,
                role,
                turn,
                legacy,
                sink.truncated,
            )))
        } else {
            RowDetail::Message {
                role: role.to_owned(),
                turn_id: turn.map(ToOwned::to_owned),
                truncated: sink.truncated,
            }
        };
        out.push(Message {
            id: TurnId(id.to_owned()),
            version: Revision(u32::from_le_bytes(head)),
            body: sink.window,
            detail: Some(detail),
        });
    };
    match entry.get("role").and_then(Value::as_str) {
        Some("user") => emit(id, "user", Some(id), false),
        Some(role @ ("assistant" | "system")) => {
            emit(id, role, non_empty_trimmed(entry.get("userTurnId")), false)
        }
        None => {
            emit(id, "user", Some(id), true);
            emit(&format!("assistant:{id}"), "assistant", Some(id), true);
        }
        _ => {}
    }
    out
}

pub fn body_chunk(
    entry: &Value,
    id: &str,
    offset: u32,
    version: Revision,
) -> Result<(String, bool), Error> {
    let row = project_at_mode(
        entry,
        Some(id),
        offset as usize,
        MAX_BODY_ESCAPED_BYTES - 2,
        false,
    )
    .pop()
    .ok_or(Error::InvalidRequest)?;
    if row.version != version {
        return Err(Error::Stale);
    }
    Ok((
        row.body,
        matches!(
            row.detail,
            Some(RowDetail::Message {
                truncated: true,
                ..
            })
        ),
    ))
}

fn entry_items_slice(entry: &Value) -> &[Value] {
    entry
        .get("items")
        .or_else(|| entry.get("assistantBlocks"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn parse_timestamp_ms(val: Option<&Value>) -> Option<u64> {
    let v = val?;
    if let Some(n) = v.as_u64() {
        return Some(n);
    }
    let s = v.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
}

fn version_matches_entry(
    entry: &Value,
    id: &str,
    turns_version: Revision,
    requested: Revision,
) -> bool {
    if turns_version == requested {
        return true;
    }
    project(entry)
        .into_iter()
        .any(|row| row.id.0 == id && row.version == requested)
}

fn hash_json_value(hasher: &mut Sha256, value: &Value) {
    match value {
        Value::Null => hasher.update([0]),
        Value::Bool(flag) => hasher.update([1, u8::from(*flag)]),
        Value::Number(num) => {
            hasher.update([2]);
            hasher.update(num.to_string().as_bytes());
            hasher.update([0]);
        }
        Value::String(s) => {
            hasher.update([3]);
            hasher.update((s.len() as u64).to_le_bytes());
            hasher.update(s.as_bytes());
        }
        Value::Array(arr) => {
            hasher.update([4]);
            hasher.update((arr.len() as u64).to_le_bytes());
            for elem in arr {
                hash_json_value(hasher, elem);
            }
        }
        Value::Object(map) => {
            hasher.update([5]);
            hasher.update((map.len() as u64).to_le_bytes());
            for (k, v) in map {
                hasher.update((k.len() as u64).to_le_bytes());
                hasher.update(k.as_bytes());
                hash_json_value(hasher, v);
            }
        }
    }
}

fn hash_turn_structured_state(hasher: &mut Sha256, entry: &Value) {
    hasher.update(b"\x1fturn-v2\x1f");
    for key in [
        "items",
        "assistantBlocks",
        "plan",
        "proposedPlan",
        "goal",
        "fileDiff",
        "fileDiffs",
        "diffs",
        "finished",
        "status",
        "cancellationReason",
        "startedAt",
        "startedAtMs",
        "endedAt",
        "endedAtMs",
        "permissionWaitMs",
        "read",
        "tokenUsage",
        "usage",
        "modelInfo",
        "modelId",
        "modelName",
        "author",
        "sender",
        "inputConfig",
        "scheduleRun",
        "derivedFrom",
        "queuedInput",
        "queueRevisionId",
        "sendStatus",
        "threadRoots",
    ] {
        if let Some(v) = entry.get(key) {
            hasher.update(key.as_bytes());
            hasher.update([0x1e]);
            hash_json_value(hasher, v);
        }
    }
}

fn entry_diffs_slice(entry: &Value) -> &[Value] {
    entry
        .get("fileDiff")
        .or_else(|| entry.get("fileDiffs"))
        .or_else(|| entry.get("diffs"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn is_pending_permission(item: &Value) -> bool {
    if item
        .get("outcome")
        .is_some_and(|outcome| !outcome.is_null())
    {
        return false;
    }
    let status = item.get("status").and_then(Value::as_str).unwrap_or("");
    matches!(status, "" | "pending" | "waiting")
        || item.get("pending").and_then(Value::as_bool) == Some(true)
}

fn is_pending_tool_call_permission(item: &Value) -> bool {
    item.get("permissionRequest")
        .and_then(Value::as_object)
        .is_some_and(|pr| pr.get("outcome").is_none_or(Value::is_null))
}

const SAFE_INPUT_CONFIG_METADATA_KEYS: &[&str] = &[
    "_lodyDeliveryKind",
    "_lodyStandaloneCreate",
    "agentConfigId",
    "agentRoleId",
    "agentRoleRevision",
    "agentRoleSnapshot",
    "modeId",
    "modelId",
    "cliType",
    "agentType",
    "memory",
    "mcpServerIds",
    "configOptionValues",
    "forkContext",
];

const EXTRA_INPUT_CONFIG_METADATA_KEYS: &[&str] = &[
    "_lodyStandaloneCreate",
    "agentRoleRevision",
    "agentRoleSnapshot",
    "cliType",
    "agentType",
    "memory",
    "mcpServerIds",
    "configOptionValues",
    "forkContext",
];

fn entry_has_turn_metadata(entry: &Value, role: &str) -> bool {
    if let Some(author) = entry.get("author").and_then(Value::as_object) {
        let kind = author.get("kind").and_then(Value::as_str);
        if kind != Some("human") || role != "user" {
            return true;
        }
    }
    if let Some(input_cfg) = entry.get("inputConfig").and_then(Value::as_object)
        && EXTRA_INPUT_CONFIG_METADATA_KEYS
            .iter()
            .any(|key| input_cfg.get(*key).is_some_and(|v| !v.is_null()))
    {
        return true;
    }
    [
        "scheduleRun",
        "derivedFrom",
        "queuedInput",
        "queueRevisionId",
        "sendStatus",
        "threadRoots",
    ]
    .iter()
    .any(|key| entry.get(*key).is_some_and(|v| !v.is_null()))
}

fn build_turn_summary(
    entry: &Value,
    role: &str,
    turn_id: Option<&str>,
    legacy: bool,
    truncated: bool,
) -> TurnSummaryDetail {
    let items = if legacy && role == "user" {
        &[][..]
    } else {
        entry_items_slice(entry)
    };
    let mut tool_call_count = 0u32;
    let mut thought_count = 0u32;
    let mut plan_count = entry
        .get("plan")
        .and_then(Value::as_array)
        .map_or(0u32, |a| u32::try_from(a.len()).unwrap_or(u32::MAX));
    let mut has_pending_permission = false;
    let mut has_proposed_plan = entry.get("proposedPlan").is_some_and(|v| !v.is_null());
    let mut has_goal = entry.get("goal").is_some_and(|v| !v.is_null());
    let mut has_subagent_task = false;
    for item in items {
        match item
            .get("type")
            .or_else(|| item.get("kind"))
            .and_then(Value::as_str)
        {
            Some("tool_call") => {
                tool_call_count = tool_call_count.saturating_add(1);
                if is_pending_tool_call_permission(item) {
                    has_pending_permission = true;
                }
            }
            Some("thought") => thought_count = thought_count.saturating_add(1),
            Some("plan") => plan_count = plan_count.saturating_add(1),
            Some("proposed_plan") => has_proposed_plan = true,
            Some("goal") => has_goal = true,
            Some("subagent_task" | "subagent_run") => has_subagent_task = true,
            Some("permission_request" | "permission") if is_pending_permission(item) => {
                has_pending_permission = true;
            }
            _ => {}
        }
    }
    let diffs = entry_diffs_slice(entry);
    let mut file_diff_add = 0u64;
    let mut file_diff_del = 0u64;
    for diff in diffs {
        file_diff_add = file_diff_add.saturating_add(
            diff.get("additions")
                .or_else(|| diff.get("add"))
                .or_else(|| diff.get("added"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
        );
        file_diff_del = file_diff_del.saturating_add(
            diff.get("deletions")
                .or_else(|| diff.get("del"))
                .or_else(|| diff.get("deleted"))
                .and_then(Value::as_u64)
                .unwrap_or(0),
        );
    }
    let status = non_empty_trimmed(entry.get("status").or_else(|| entry.get("outcome")))
        .map(ToOwned::to_owned);
    let finished = entry
        .get("finished")
        .and_then(Value::as_bool)
        .unwrap_or(matches!(
            status.as_deref(),
            Some("finished" | "completed" | "cancelled" | "canceled" | "failed" | "stopped")
        ));
    let usage = entry.get("tokenUsage").or_else(|| entry.get("usage"));
    let model_info = entry.get("modelInfo");
    let input_cfg = entry.get("inputConfig");
    let author = entry.get("author").or_else(|| entry.get("sender"));
    TurnSummaryDetail {
        role: role.to_owned(),
        user_turn_id: turn_id.map(ToOwned::to_owned),
        acp_turn_id: non_empty_trimmed(entry.get("acpTurnId").or_else(|| entry.get("lodyTurnId")))
            .map(ToOwned::to_owned),
        timestamp_ms: parse_timestamp_ms(
            entry.get("timestampMs").or_else(|| entry.get("timestamp")),
        ),
        started_at_ms: parse_timestamp_ms(
            entry.get("startedAtMs").or_else(|| entry.get("startedAt")),
        ),
        ended_at_ms: parse_timestamp_ms(entry.get("endedAtMs").or_else(|| entry.get("endedAt"))),
        permission_wait_ms: entry.get("permissionWaitMs").and_then(Value::as_u64),
        status,
        cancellation_reason: non_empty_trimmed(entry.get("cancellationReason"))
            .map(ToOwned::to_owned),
        finished,
        read: entry
            .get("read")
            .or_else(|| entry.get("isRead"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        item_count: u32::try_from(items.len()).unwrap_or(u32::MAX),
        plan_count,
        tool_call_count,
        thought_count,
        has_pending_permission,
        has_proposed_plan,
        has_goal,
        has_subagent_task,
        user_id: non_empty_trimmed(
            entry
                .get("userId")
                .or_else(|| author.and_then(|s| s.get("userId"))),
        )
        .map(ToOwned::to_owned),
        author_name: non_empty_trimmed(
            entry
                .get("authorName")
                .or_else(|| author.and_then(|s| s.get("name").or_else(|| s.get("label")))),
        )
        .map(ToOwned::to_owned),
        author_kind: non_empty_trimmed(author.and_then(|s| s.get("kind"))).map(ToOwned::to_owned),
        model_id: non_empty_trimmed(
            model_info
                .and_then(|m| m.get("modelId"))
                .or_else(|| entry.get("modelId"))
                .or_else(|| usage.and_then(|u| u.get("modelId")))
                .or_else(|| input_cfg.and_then(|c| c.get("modelId"))),
        )
        .map(ToOwned::to_owned),
        model_name: non_empty_trimmed(
            model_info
                .and_then(|m| m.get("name"))
                .or_else(|| entry.get("modelName"))
                .or_else(|| usage.and_then(|u| u.get("modelName"))),
        )
        .map(ToOwned::to_owned),
        input_tokens: entry
            .get("inputTokens")
            .or_else(|| usage.and_then(|u| u.get("inputTokens")))
            .and_then(Value::as_u64),
        output_tokens: entry
            .get("outputTokens")
            .or_else(|| usage.and_then(|u| u.get("outputTokens")))
            .and_then(Value::as_u64),
        cache_read_input_tokens: entry
            .get("cacheReadInputTokens")
            .or_else(|| usage.and_then(|u| u.get("cacheReadInputTokens")))
            .and_then(Value::as_u64),
        cache_creation_input_tokens: entry
            .get("cacheCreationInputTokens")
            .or_else(|| usage.and_then(|u| u.get("cacheCreationInputTokens")))
            .and_then(Value::as_u64),
        reasoning_output_tokens: entry
            .get("reasoningOutputTokens")
            .or_else(|| usage.and_then(|u| u.get("reasoningOutputTokens")))
            .and_then(Value::as_u64),
        file_diff_count: u32::try_from(diffs.len()).unwrap_or(u32::MAX),
        file_diff_add,
        file_diff_del,
        agent_config_id: non_empty_trimmed(
            entry
                .get("agentConfigId")
                .or_else(|| input_cfg.and_then(|c| c.get("agentConfigId"))),
        )
        .map(ToOwned::to_owned),
        agent_role_id: non_empty_trimmed(
            entry
                .get("agentRoleId")
                .or_else(|| input_cfg.and_then(|c| c.get("agentRoleId"))),
        )
        .map(ToOwned::to_owned),
        mode_id: non_empty_trimmed(
            entry
                .get("modeId")
                .or_else(|| input_cfg.and_then(|c| c.get("modeId"))),
        )
        .map(ToOwned::to_owned),
        delivery_kind: non_empty_trimmed(
            entry
                .get("deliveryKind")
                .or_else(|| input_cfg.and_then(|c| c.get("_lodyDeliveryKind"))),
        )
        .map(ToOwned::to_owned),
        has_turn_metadata: entry_has_turn_metadata(entry, role),
        truncated,
    }
}

fn is_safe_workspace_relative_path(value: &str) -> bool {
    if let Some(rest) = value.strip_prefix('\0') {
        let Some((root_id, rel)) = rest.split_once('\0') else {
            return false;
        };
        return !root_id.is_empty() && root_id != "main" && is_safe_workspace_relative_path(rel);
    }
    if value.is_empty() || value.contains('\0') {
        return false;
    }
    let normalized = value.replace('\\', "/");
    if normalized == "." || normalized.starts_with('/') {
        return false;
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2
        && bytes.first().is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(1) == Some(&b':')
    {
        return false;
    }
    !normalized.split('/').any(|segment| segment == "..")
}

fn copy_present_keys(dst: &mut serde_json::Map<String, Value>, src: &Value, keys: &[&str]) {
    let Some(obj) = src.as_object() else {
        return;
    };
    for &key in keys {
        if let Some(val) = obj.get(key)
            && !val.is_null()
        {
            dst.insert(key.to_owned(), val.clone());
        }
    }
}

fn extract_safe_image_payload(img: &Value) -> Value {
    let mut out = serde_json::Map::new();
    if let Some(id) = img
        .get("imageId")
        .or_else(|| img.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 256)
    {
        out.insert("imageId".to_owned(), Value::String(id.to_owned()));
    }
    if let Some(mime) = img.get("mimeType").and_then(Value::as_str) {
        out.insert("mimeType".to_owned(), Value::String(mime.to_owned()));
    }
    if let Some(name) = img
        .get("fileName")
        .or_else(|| img.get("name"))
        .and_then(Value::as_str)
    {
        out.insert("fileName".to_owned(), Value::String(name.to_owned()));
    }
    if let Some(size) = img.get("sizeBytes").and_then(Value::as_u64) {
        out.insert("sizeBytes".to_owned(), json!(size));
    }
    copy_present_keys(
        &mut out,
        img,
        &[
            "width",
            "height",
            "transport",
            "machineId",
            "localImageId",
            "encryption",
            "storageSessionId",
        ],
    );
    Value::Object(out)
}

fn extract_safe_blocks(entry: &Value) -> Value {
    let mut items: Vec<Value> = Vec::new();
    for (index, item) in entry_items_slice(entry).iter().enumerate() {
        let Some(kind) = item
            .get("type")
            .or_else(|| item.get("kind"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        match kind {
            "text" | "markdown" => {
                let mut block = serde_json::Map::new();
                block.insert("index".to_owned(), json!(index));
                block.insert("kind".to_owned(), json!("markdown"));
                block.insert(
                    "text".to_owned(),
                    json!(item.get("text").and_then(Value::as_str).unwrap_or("")),
                );
                copy_present_keys(&mut block, item, &["messagePhase", "spans"]);
                items.push(Value::Object(block));
            }
            "thought" => items.push(json!({
                "index": index,
                "kind": "thought",
                "text": item.get("text").and_then(Value::as_str).unwrap_or(""),
            })),
            "tool_call" => {
                let mut block = serde_json::Map::new();
                block.insert("index".to_owned(), json!(index));
                block.insert("kind".to_owned(), json!("toolCall"));
                block.insert(
                    "id".to_owned(),
                    json!(
                        item.get("id")
                            .or_else(|| item.get("toolCallId"))
                            .and_then(Value::as_str)
                    ),
                );
                block.insert(
                    "title".to_owned(),
                    json!(
                        item.get("title")
                            .or_else(|| item.get("name"))
                            .and_then(Value::as_str)
                    ),
                );
                block.insert(
                    "status".to_owned(),
                    json!(item.get("status").and_then(Value::as_str)),
                );
                block.insert(
                    "toolKind".to_owned(),
                    json!(item.get("kind").and_then(Value::as_str)),
                );
                copy_present_keys(
                    &mut block,
                    item,
                    &[
                        "permissionRequest",
                        "content",
                        "locations",
                        "rawInput",
                        "rawOutput",
                        "_meta",
                        "activityKind",
                        "toolName",
                        "schedulingTimeZone",
                        "recordedAtMs",
                        "startedAtMs",
                        "endedAtMs",
                    ],
                );
                items.push(Value::Object(block));
            }
            "permission_request" | "permission" => {
                let mut block = serde_json::Map::new();
                block.insert("index".to_owned(), json!(index));
                block.insert("kind".to_owned(), json!("permission"));
                block.insert(
                    "id".to_owned(),
                    json!(
                        item.get("id")
                            .or_else(|| item.get("requestId"))
                            .and_then(Value::as_str)
                    ),
                );
                block.insert(
                    "status".to_owned(),
                    json!(item.get("status").and_then(Value::as_str)),
                );
                block.insert(
                    "title".to_owned(),
                    json!(item.get("title").and_then(Value::as_str)),
                );
                if let Some(tool_kind) = item.get("kind").and_then(Value::as_str)
                    && tool_kind != "permission_request"
                    && tool_kind != "permission"
                {
                    block.insert("toolKind".to_owned(), json!(tool_kind));
                }
                copy_present_keys(
                    &mut block,
                    item,
                    &[
                        "toolCallId",
                        "options",
                        "_meta",
                        "outcome",
                        "content",
                        "locations",
                        "rawInput",
                    ],
                );
                items.push(Value::Object(block));
            }
            "image" | "file" | "local_attachment" => {
                let media_kind = if kind == "local_attachment" {
                    item.get("kind")
                        .and_then(Value::as_str)
                        .filter(|k| matches!(*k, "image" | "file"))
                        .unwrap_or("file")
                } else {
                    kind
                };
                let mut block = json!({
                    "index": index,
                    "kind": "media",
                    "mediaKind": media_kind,
                    "sourceKind": kind,
                    "name": item.get("fileName").or_else(|| item.get("name")).and_then(Value::as_str),
                    "mimeType": item.get("mimeType").and_then(Value::as_str),
                    "sizeBytes": item.get("sizeBytes").and_then(Value::as_u64),
                });
                if let Some(obj) = block.as_object_mut() {
                    if let Some(id) = item
                        .get("fileId")
                        .or_else(|| item.get("imageId"))
                        .or_else(|| item.get("attachmentId"))
                        .or_else(|| item.get("id"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && s.len() <= 256)
                    {
                        obj.insert("id".to_owned(), Value::String(id.to_owned()));
                    }
                    if let Some(transport) = item
                        .get("transport")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && s.len() <= 64)
                    {
                        obj.insert("transport".to_owned(), Value::String(transport.to_owned()));
                    }
                    if let Some(sha256) = item
                        .get("sha256")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && s.len() <= 128)
                    {
                        obj.insert("sha256".to_owned(), Value::String(sha256.to_owned()));
                    }
                    if let Some(uploaded_at) = item.get("uploadedAt") {
                        match uploaded_at {
                            Value::String(s) if !s.is_empty() && s.len() <= 64 => {
                                obj.insert("uploadedAt".to_owned(), Value::String(s.clone()));
                            }
                            Value::Number(n) if n.is_u64() || n.is_i64() => {
                                obj.insert("uploadedAt".to_owned(), Value::Number(n.clone()));
                            }
                            _ => {}
                        }
                    }
                    if let Some(text_preview) = item.get("textPreview").and_then(Value::as_bool) {
                        obj.insert("textPreview".to_owned(), Value::Bool(text_preview));
                    }
                    if let Some(machine_id) = item
                        .get("machineId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && s.len() <= 256)
                    {
                        obj.insert("machineId".to_owned(), Value::String(machine_id.to_owned()));
                    }
                    if kind == "image" {
                        copy_present_keys(
                            obj,
                            item,
                            &[
                                "width",
                                "height",
                                "localImageId",
                                "encryption",
                                "storageSessionId",
                            ],
                        );
                    } else if kind == "file" {
                        if let Some(source_path) = item
                            .get("sourcePath")
                            .and_then(Value::as_str)
                            .filter(|s| is_safe_workspace_relative_path(s))
                        {
                            obj.insert(
                                "sourcePath".to_owned(),
                                Value::String(source_path.to_owned()),
                            );
                        }
                        copy_present_keys(obj, item, &["encryption", "storageSessionId"]);
                    }
                }
                items.push(block);
            }
            "image_group" => {
                if let Some(images) = item.get("images").and_then(Value::as_array) {
                    let safe_images: Vec<Value> = images
                        .iter()
                        .map(extract_safe_image_payload)
                        .collect();
                    items.push(json!({
                        "index": index,
                        "kind": "image_group",
                        "images": safe_images,
                    }));
                }
            }
            "plan" => {
                let mut block = serde_json::Map::new();
                block.insert("index".to_owned(), json!(index));
                block.insert("kind".to_owned(), json!("plan"));
                block.insert(
                    "entries".to_owned(),
                    item.get("entries")
                        .cloned()
                        .unwrap_or_else(|| Value::Array(Vec::new())),
                );
                items.push(Value::Object(block));
            }
            "proposed_plan" => items.push(json!({
                "index": index,
                "kind": "proposed_plan",
                "turnId": item.get("turnId").and_then(Value::as_str),
                "markdown": item.get("markdown").or_else(|| item.get("text")).and_then(Value::as_str),
                "status": item.get("status").and_then(Value::as_str),
                "isLatest": item.get("isLatest").and_then(Value::as_bool),
            })),
            "goal" => {
                let mut block = serde_json::Map::new();
                block.insert("index".to_owned(), json!(index));
                block.insert("kind".to_owned(), json!("goal"));
                block.insert(
                    "threadId".to_owned(),
                    json!(item.get("threadId").and_then(Value::as_str)),
                );
                block.insert(
                    "objective".to_owned(),
                    json!(
                        item.get("objective")
                            .or_else(|| item.get("text"))
                            .and_then(Value::as_str)
                    ),
                );
                block.insert(
                    "status".to_owned(),
                    json!(item.get("status").and_then(Value::as_str)),
                );
                copy_present_keys(
                    &mut block,
                    item,
                    &[
                        "turnId",
                        "tokenBudget",
                        "tokensUsed",
                        "timeUsedSeconds",
                        "createdAt",
                        "updatedAt",
                    ],
                );
                items.push(Value::Object(block));
            }
            "system_notice" => {
                let mut block = serde_json::Map::new();
                block.insert("index".to_owned(), json!(index));
                block.insert("kind".to_owned(), json!("system_notice"));
                block.insert(
                    "name".to_owned(),
                    json!(item.get("name").and_then(Value::as_str)),
                );
                block.insert(
                    "text".to_owned(),
                    json!(item.get("text").and_then(Value::as_str)),
                );
                copy_present_keys(&mut block, item, &["meta"]);
                items.push(Value::Object(block));
            }
            "subagent_task" | "subagent_run" => {
                let mut block = serde_json::Map::new();
                block.insert("index".to_owned(), json!(index));
                block.insert("kind".to_owned(), json!("subagent_task"));
                block.insert(
                    "taskId".to_owned(),
                    json!(
                        item.get("taskId")
                            .or_else(|| item.get("runId"))
                            .or_else(|| item.get("id"))
                            .and_then(Value::as_str)
                    ),
                );
                block.insert(
                    "status".to_owned(),
                    json!(item.get("status").and_then(Value::as_str)),
                );
                block.insert(
                    "title".to_owned(),
                    json!(item.get("title").and_then(Value::as_str)),
                );
                block.insert(
                    "sessionId".to_owned(),
                    json!(
                        item.pointer("/run/sessionId")
                            .or_else(|| item.get("sessionId"))
                            .or_else(|| item.get("childSessionId"))
                            .and_then(Value::as_str)
                    ),
                );
                copy_present_keys(
                    &mut block,
                    item,
                    &[
                        "run",
                        "taskKind",
                        "actor",
                        "parentTaskId",
                        "modelId",
                        "startedAtEpochSeconds",
                        "endedAtEpochSeconds",
                        "event",
                        "toolUseId",
                        "subagentType",
                        "taskType",
                        "workflowName",
                        "description",
                        "summary",
                        "rawStatus",
                        "usage",
                        "lastToolName",
                        "isBackgrounded",
                        "error",
                        "skipTranscript",
                        "hasOutputFile",
                    ],
                );
                items.push(Value::Object(block));
            }
            other => {
                let mut sanitized = item.as_object().cloned().unwrap_or_default();
                sanitized.insert("type".to_owned(), Value::String(other.to_owned()));
                sanitized.remove("localPath");
                if sanitized
                    .get("sourcePath")
                    .and_then(Value::as_str)
                    .is_some_and(|p| !is_safe_workspace_relative_path(p))
                {
                    sanitized.remove("sourcePath");
                }
                items.push(json!({
                    "index": index,
                    "kind": other,
                    "block": Value::Object(sanitized),
                }));
            }
        }
    }
    Value::Array(items)
}

fn extract_block_detail(
    entry: &Value,
    item_index: usize,
    sub_field: BlockSubField,
) -> Result<Value, Error> {
    let item = entry_items_slice(entry)
        .get(item_index)
        .ok_or(Error::NotFound)?;
    let val = match sub_field {
        BlockSubField::Text => item.get("text").cloned().unwrap_or(Value::Null),
        BlockSubField::Input => item
            .get("rawInput")
            .or_else(|| item.get("input"))
            .cloned()
            .unwrap_or(Value::Null),
        BlockSubField::Output => item
            .get("rawOutput")
            .or_else(|| item.get("output"))
            .or_else(|| item.get("content"))
            .cloned()
            .unwrap_or(Value::Null),
        BlockSubField::Diff => item
            .get("diff")
            .or_else(|| item.get("fileDiffs"))
            .cloned()
            .unwrap_or(Value::Null),
        BlockSubField::Raw => json!({
            "kind": item.get("type").or_else(|| item.get("kind")),
            "id": item.get("id").or_else(|| item.get("toolCallId")),
            "title": item.get("title").or_else(|| item.get("name")),
            "status": item.get("status"),
            "text": item.get("text"),
        }),
    };
    Ok(val)
}

fn extract_safe_file_diffs(entry: &Value) -> Value {
    Value::Array(
        entry_diffs_slice(entry)
            .iter()
            .map(|d| {
                let mut out = serde_json::Map::new();
                let path = d.get("filePath").or_else(|| d.get("path")).cloned();
                if let Some(p) = path.clone() {
                    out.insert("filePath".to_owned(), p.clone());
                    out.insert("path".to_owned(), p);
                }
                let add = d
                    .get("add")
                    .or_else(|| d.get("additions"))
                    .or_else(|| d.get("added"))
                    .cloned();
                if let Some(a) = add {
                    out.insert("add".to_owned(), a.clone());
                    out.insert("additions".to_owned(), a);
                }
                let del = d
                    .get("del")
                    .or_else(|| d.get("deletions"))
                    .or_else(|| d.get("deleted"))
                    .cloned();
                if let Some(dl) = del {
                    out.insert("del".to_owned(), dl.clone());
                    out.insert("deletions".to_owned(), dl);
                }
                if let Some(patch) = d.get("patch").or_else(|| d.get("diff"))
                    && !patch.is_null()
                {
                    out.insert("patch".to_owned(), patch.clone());
                }
                copy_present_keys(
                    &mut out,
                    d,
                    &[
                        "status",
                        "oldPath",
                        "newPath",
                        "binary",
                        "isBinary",
                        "isNew",
                        "isDeleted",
                        "isRenamed",
                        "hunks",
                        "beforeHash",
                        "afterHash",
                    ],
                );
                Value::Object(out)
            })
            .collect(),
    )
}

fn extract_safe_plan(entry: &Value) -> Value {
    json!({
        "plan": entry.get("plan").cloned().unwrap_or(Value::Null),
        "proposedPlan": entry.get("proposedPlan").cloned().unwrap_or(Value::Null),
    })
}

fn extract_safe_assets(entry: &Value) -> Value {
    let items: Vec<Value> = entry_items_slice(entry)
        .iter()
        .filter_map(|item| {
            let kind = item.get("type").and_then(Value::as_str)?;
            if !matches!(kind, "image" | "image_group" | "file" | "local_attachment") {
                return None;
            }
            Some(json!({
                "kind": kind,
                "name": item.get("fileName").or_else(|| item.get("name")),
                "mimeType": item.get("mimeType"),
                "sizeBytes": item.get("sizeBytes"),
            }))
        })
        .collect();
    Value::Array(items)
}

fn extract_safe_subagent_run(
    entry: &Value,
    session_id: &str,
    run_id: &str,
) -> Result<Value, Error> {
    entry_items_slice(entry)
        .iter()
        .find(|item| {
            let item_run = item
                .get("taskId")
                .or_else(|| item.get("runId"))
                .or_else(|| item.get("id"))
                .and_then(Value::as_str);
            let item_sid = item
                .pointer("/run/sessionId")
                .or_else(|| item.get("sessionId"))
                .or_else(|| item.get("childSessionId"))
                .and_then(Value::as_str);
            item_run == Some(run_id) && (item_sid.is_none() || item_sid == Some(session_id))
        })
        .map(|item| {
            if let Some(run_obj) = item.get("run").and_then(Value::as_object) {
                let mut out = run_obj.clone();
                if !out.contains_key("sessionId") {
                    out.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
                }
                Value::Object(out)
            } else {
                json!({
                    "sessionId": item.get("sessionId").or_else(|| item.get("childSessionId")),
                    "runId": item.get("taskId").or_else(|| item.get("runId")).or_else(|| item.get("id")),
                    "status": item.get("status"),
                    "title": item.get("title"),
                    "summary": item.get("summary").or_else(|| item.get("text")),
                })
            }
        })
        .ok_or(Error::NotFound)
}

/// Classify `Position::Around` anchor resolution for one projected page.
pub fn around_anchor_status(has_target: bool, partial: bool) -> AnchorStatus {
    if has_target {
        AnchorStatus::Hit
    } else if partial {
        AnchorStatus::Unavailable
    } else {
        AnchorStatus::Missing { neighbor: None }
    }
}

/// Raw byte length to request for a base64-encoded `AssetBytes` range read.
pub fn range_asset_raw_len(range_bytes: u32) -> usize {
    (usize::try_from(range_bytes)
        .unwrap_or(1024)
        .saturating_mul(3)
        / 4)
    .clamp(1, 32 * 1024)
}

/// Build the internal `assets` list payload for an `AssetBytes` range read.
pub fn range_asset_list_payload(req: &RangeRead) -> Value {
    json!({
        "action": "list",
        "sessionId": req.query.session_id,
        "id": req.query.id.0,
        "version": req.query.version,
    })
}

/// Build the internal `assets` chunk payload for an `AssetBytes` range read.
pub fn range_asset_chunk_payload(
    req: &RangeRead,
    asset_id: &str,
    index: u64,
    offset: u64,
) -> Value {
    json!({
        "action": "chunk",
        "sessionId": req.query.session_id,
        "id": req.query.id.0,
        "version": req.query.version,
        "assetId": asset_id,
        "index": index,
        "offset": offset,
        "length": range_asset_raw_len(req.range.bytes),
    })
}

/// Compare two authoritative Roost hex keys without duplicating ordering logic.
pub fn compare_roost_keys(left: Option<&str>, right: Option<&str>) -> TurnOrderResult {
    let ordering = match (left, right) {
        (Some(l), Some(r)) => match l.cmp(r) {
            std::cmp::Ordering::Less => TurnOrdering::Before,
            std::cmp::Ordering::Equal => TurnOrdering::Equal,
            std::cmp::Ordering::Greater => TurnOrdering::After,
        },
        _ => TurnOrdering::Unknown,
    };
    TurnOrderResult { ordering }
}

/// Locate an asset index by opaque `assetId` in an `AssetListResponse` JSON value.
pub fn asset_index_from_list(list: &Value, asset_id: &str) -> Result<u64, Error> {
    list["items"]
        .as_array()
        .and_then(|arr| {
            arr.iter().find_map(|item| {
                (item["assetId"].as_str() == Some(asset_id))
                    .then(|| item["index"].as_u64())
                    .flatten()
            })
        })
        .ok_or(Error::NotFound)
}

/// Convert an `AssetChunkResponse` JSON value into a canonical `RangeResult`.
pub fn asset_chunk_to_range(
    scope_id: ScopeId,
    req: &RangeRead,
    offset: u64,
    chunk: &Value,
) -> RangeResult {
    let step = chunk["length"].as_u64().unwrap_or(0);
    RangeResult {
        scope_id,
        id: req.query.id.clone(),
        version: req.query.version,
        start: offset,
        data: chunk["base64"].as_str().unwrap_or("").to_owned(),
        next: chunk["more"]
            .as_bool()
            .unwrap_or(false)
            .then_some(RangeStart::Offset(offset.saturating_add(step))),
    }
}

fn range_envelope_overhead(
    scope_id: ScopeId,
    req: &RangeRead,
    offset: u64,
    with_next: bool,
) -> Result<u32, Error> {
    let probe = RangeResult {
        scope_id,
        id: req.query.id.clone(),
        version: req.query.version,
        start: offset,
        data: String::new(),
        next: with_next.then_some(RangeStart::Offset(u64::MAX)),
    };
    let encoded = serde_json::to_vec(&Reply {
        id: u32::MAX,
        result: &probe,
    })
    .map_err(|_| Error::InvalidRequest)?;
    u32::try_from(encoded.len()).map_err(|_| Error::BudgetTooSmall)
}

fn fit_utf8_prefix_for_json_budget(text: &str, max_json_bytes: usize) -> (usize, bool) {
    let mut used = 0usize;
    let mut end = 0usize;
    for (idx, ch) in text.char_indices() {
        let ch_len = json_escaped_char_len(ch);
        let Some(next_used) = used.checked_add(ch_len) else {
            return (end, true);
        };
        if next_used > max_json_bytes {
            return (end, true);
        }
        used = next_used;
        end = idx + ch.len_utf8();
    }
    (end, false)
}

/// Slice a non-asset field from one authorized turn entry on UTF-8 boundaries,
/// reserving exact JSON-RPC `RangeResult` envelope overhead and counting
/// JSON-escaped bytes so the returned slice always fits `req.range.bytes`.
pub fn slice_entry_range(
    scope_id: ScopeId,
    entry: &Value,
    req: &RangeRead,
) -> Result<RangeResult, Error> {
    let RangeStart::Offset(offset) = req.range.start else {
        return Err(Error::InvalidRequest);
    };
    let overhead_with_next = range_envelope_overhead(scope_id, req, offset, true)?;
    let overhead_without_next = range_envelope_overhead(scope_id, req, offset, false)?;
    if req.range.bytes < overhead_without_next {
        return Err(Error::BudgetTooSmall);
    }
    let budget_with_next = req.range.bytes.saturating_sub(overhead_with_next);
    let budget_without_next = req.range.bytes.saturating_sub(overhead_without_next);

    let result = if req.query.field == FieldTarget::Body {
        if budget_with_next > 0 {
            let (data, next) = body_chunk_for_range(
                entry,
                &req.query.id.0,
                req.query.version,
                offset,
                budget_with_next,
            )?;
            RangeResult {
                scope_id,
                id: req.query.id.clone(),
                version: req.query.version,
                start: offset,
                data,
                next,
            }
        } else if budget_without_next > 0 {
            let (data, next) = body_chunk_for_range(
                entry,
                &req.query.id.0,
                req.query.version,
                offset,
                budget_without_next,
            )?;
            if next.is_some() {
                return Err(Error::BudgetTooSmall);
            }
            RangeResult {
                scope_id,
                id: req.query.id.clone(),
                version: req.query.version,
                start: offset,
                data,
                next: None,
            }
        } else {
            return Err(Error::BudgetTooSmall);
        }
    } else {
        let text = extract_field_text(entry, &req.query.id.0, req.query.version, &req.query.field)?;
        let start = usize::try_from(offset).map_err(|_| Error::InvalidRequest)?;
        if start > text.len() || !text.is_char_boundary(start) {
            return Err(Error::InvalidRequest);
        }
        let rest = text.get(start..).ok_or(Error::InvalidRequest)?;
        let (all_end, exceeds_final_budget) =
            fit_utf8_prefix_for_json_budget(rest, budget_without_next as usize);
        let (end, truncated) = if !exceeds_final_budget {
            (all_end, false)
        } else {
            let (chunk_end, _) = fit_utf8_prefix_for_json_budget(rest, budget_with_next as usize);
            if chunk_end == 0 && !rest.is_empty() {
                return Err(Error::BudgetTooSmall);
            }
            (chunk_end, true)
        };
        let data = rest.get(..end).ok_or(Error::InvalidRequest)?.to_owned();
        let next = if truncated {
            let next_off = start.checked_add(end).ok_or(Error::InvalidRequest)?;
            Some(RangeStart::Offset(
                u64::try_from(next_off).map_err(|_| Error::InvalidRequest)?,
            ))
        } else {
            None
        };
        RangeResult {
            scope_id,
            id: req.query.id.clone(),
            version: req.query.version,
            start: offset,
            data,
            next,
        }
    };
    result.validated_len(u32::MAX, &req.range)?;
    Ok(result)
}

fn extract_safe_user_input(entry: &Value) -> Value {
    let mut out = serde_json::Map::new();
    out.insert(
        "prompt".to_owned(),
        entry
            .pointer("/inputConfig/prompt")
            .or_else(|| entry.get("userPrompt"))
            .cloned()
            .unwrap_or(Value::Null),
    );
    out.insert(
        "quotes".to_owned(),
        entry.get("quotes").cloned().unwrap_or(Value::Null),
    );
    if let Some(author) = entry.get("author")
        && author.is_object()
    {
        out.insert("author".to_owned(), author.clone());
    }
    if let Some(input_cfg) = entry.get("inputConfig")
        && input_cfg.is_object()
    {
        let mut safe_cfg = serde_json::Map::new();
        copy_present_keys(&mut safe_cfg, input_cfg, SAFE_INPUT_CONFIG_METADATA_KEYS);
        if !safe_cfg.is_empty() {
            out.insert("inputConfig".to_owned(), Value::Object(safe_cfg));
        }
    }
    copy_present_keys(
        &mut out,
        entry,
        &[
            "scheduleRun",
            "derivedFrom",
            "queuedInput",
            "queueRevisionId",
            "sendStatus",
            "threadRoots",
        ],
    );
    Value::Object(out)
}

fn stream_standard_body(entry: &Value, role: &str, sink: &mut BodyStream) {
    let items = entry
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for item in items {
        stream_visible_item(role, item, sink);
    }
    if !sink.has_any
        && role == "user"
        && let Some(prompt) = non_empty_trimmed(entry.pointer("/inputConfig/prompt"))
    {
        sink.push_part(prompt);
    }
}

fn stream_legacy_assistant_body(entry: &Value, sink: &mut BodyStream) {
    let Some(blocks) = entry.get("assistantBlocks").and_then(Value::as_array) else {
        return;
    };
    for block in blocks {
        // Only emit visible text blocks; omit tool calls and permission requests.
        if block.get("kind").and_then(Value::as_str) != Some("text") {
            continue;
        }
        if let Some(text) = non_empty_trimmed(block.get("text")) {
            sink.push_part(text);
        }
    }
}

fn stream_visible_item(role: &str, item: &Value, sink: &mut BodyStream) {
    let Some(item_type) = item.get("type").and_then(Value::as_str) else {
        return;
    };
    if role == "system" {
        match item_type {
            "operation_completion" => {
                if let Some(summary) = format_operation_completion_summary(item) {
                    sink.push_part(&summary);
                }
            }
            "system_notice" => {
                if let Some(text) = format_system_notice(item) {
                    sink.push_part(text);
                }
            }
            _ => {}
        }
        return;
    }
    match item_type {
        "text" => {
            if let Some(text) = non_empty_trimmed(item.get("text")) {
                sink.push_part(text);
            }
        }
        "image" => stream_media_label(
            "image",
            item.get("fileName").or_else(|| item.get("name")),
            sink,
        ),
        "image_group" => {
            if let Some(images) = item.get("images").and_then(Value::as_array) {
                for img in images {
                    stream_media_label("image", img.get("name"), sink);
                }
            }
        }
        "file" | "local_attachment" => stream_media_label(
            "file",
            item.get("fileName").or_else(|| item.get("name")),
            sink,
        ),
        "operation_completion" => {
            if let Some(summary) = format_operation_completion_summary(item) {
                sink.push_part(&summary);
            }
        }
        _ => {}
    }
}

fn stream_media_label(kind: &str, name: Option<&Value>, sink: &mut BodyStream) {
    sink.begin_part();
    sink.push_raw("[");
    sink.push_raw(kind);
    if let Some(n) = non_empty_trimmed(name) {
        sink.push_raw(": ");
        sink.push_raw(n);
    }
    sink.push_raw("]");
}

fn format_system_notice(item: &Value) -> Option<&str> {
    if let Some(text) = non_empty_trimmed(item.get("text")) {
        return Some(text);
    }
    // Never serialize `meta` (it may carry internal session/ACP receipts).
    match item.get("name").and_then(Value::as_str) {
        Some("agent_switched") => Some("[agent switched]"),
        _ => None,
    }
}

fn format_operation_completion_summary(item: &Value) -> Option<String> {
    let op_id = non_empty_trimmed(item.get("operationId"))?;
    let op_kind = non_empty_trimmed(item.get("operationKind")).unwrap_or("operation");
    let completion = item.get("completion")?;
    let comp_type = non_empty_trimmed(completion.get("type")).unwrap_or("completed");
    let items = completion
        .get("items")
        .or_else(|| completion.pointer("/value/items"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut targets = Vec::new();
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for entry in items {
        if targets.len() < MAX_SUMMARY_TARGETS
            && let Some(sid) = non_empty_trimmed(entry.pointer("/target/sessionId"))
        {
            match non_empty_trimmed(entry.get("label")) {
                Some(label) => targets.push(format!("{label}({sid})")),
                None => targets.push(sid.to_string()),
            }
        }
        if let Some(status) = non_empty_trimmed(entry.get("status")) {
            *counts.entry(status).or_insert(0) += 1;
        }
    }

    let counts_suffix = if counts.is_empty() {
        String::new()
    } else {
        let joined: Vec<String> = counts
            .into_iter()
            .map(|(status, count)| format!("{count} {status}"))
            .collect();
        format!(" ({})", joined.join(", "))
    };
    let targets_suffix = if targets.is_empty() {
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
        "[operation_completion {op_id} ({op_kind}): {comp_type}{counts_suffix}{targets_suffix}]"
    ))
}

fn non_empty_trimmed(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(js_trim)
        .filter(|s| !s.is_empty())
}

/// Exact JSON string byte width for one UTF-8 scalar, matching `serde_json`'s ESCAPE table.
fn json_escaped_char_len(ch: char) -> usize {
    match ch {
        '"' | '\\' | '\x08' | '\x0c' | '\n' | '\r' | '\t' => 2,
        '\x00'..='\x1f' => 6,
        _ => ch.len_utf8(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::next::encoded_len;
    use serde_json::json;

    fn body_chunk(entry: &Value, id: &str, offset: u32) -> Result<(String, bool), Error> {
        let version = project(entry)
            .into_iter()
            .find(|row| row.id.0 == id)
            .ok_or(Error::InvalidRequest)?
            .version;
        super::body_chunk(entry, id, offset, version)
    }

    fn read_all_chunks(entry: &Value, id: &str, start_offset: u32) -> String {
        let mut offset = start_offset;
        let mut out = String::new();
        loop {
            let (chunk, more) = body_chunk(entry, id, offset).expect("body_chunk");
            assert!(
                encoded_len(&chunk, MAX_BODY_ESCAPED_BYTES as u32).is_ok(),
                "chunk exceeded escaped byte budget"
            );
            offset = offset
                .checked_add(u32::try_from(chunk.len()).expect("chunk len u32"))
                .expect("offset overflow");
            out.push_str(&chunk);
            if !more {
                break;
            }
        }
        out
    }

    fn expected_version(id: &str, role: &str, turn_id: Option<&str>, full_body: &str) -> Revision {
        let mut hasher = Sha256::new();
        for part in [
            id.as_bytes(),
            b"\0",
            role.as_bytes(),
            b"\0",
            turn_id.unwrap_or("").as_bytes(),
            b"\0",
            full_body.as_bytes(),
        ] {
            hasher.update(part);
        }
        let digest = hasher.finalize();
        let mut head = [0u8; 4];
        head.copy_from_slice(&digest[..4]);
        Revision(u32::from_le_bytes(head))
    }

    #[test]
    fn projects_standard_user_media_and_ignores_internal_metadata() {
        let entry = json!({
            "id": "u-1",
            "role": "user",
            "timestamp": "2026-12-30T00:00:00.000Z",
            "userPrompt": "ignored because role is present",
            "inputConfig": {
                "prompt": "ignored fallback",
                "mcpServerIds": ["secret-mcp"],
                "agentRoleSnapshot": { "secret": "role" }
            },
            "items": [
                { "type": "text", "text": "Look at these" },
                { "type": "image", "name": "shot.png", "url": "https://internal.invalid/x" },
                {
                    "type": "image_group",
                    "images": [
                        { "name": "a.png" },
                        {}
                    ]
                },
                {
                    "type": "file",
                    "fileName": "notes.md",
                    "fileId": "fid-secret",
                    "sha256": "deadbeef",
                    "sourcePath": "/private/secret"
                }
            ]
        });

        let msgs = project(&entry);
        assert_eq!(msgs.len(), 1);
        let msg = &msgs[0];
        assert_eq!(msg.id, TurnId("u-1".to_string()));
        assert_eq!(
            msg.body,
            "Look at these\n\n[image: shot.png]\n\n[image: a.png]\n\n[image]\n\n[file: notes.md]"
        );
        assert_eq!(
            msg.detail,
            Some(RowDetail::Message {
                role: "user".to_string(),
                turn_id: Some("u-1".to_string()),
                truncated: false,
            })
        );
        for secret in [
            "ignored because role",
            "secret-mcp",
            "fid-secret",
            "deadbeef",
            "/private/secret",
            "internal.invalid",
        ] {
            assert!(!msg.body.contains(secret), "leaked {secret}");
        }
    }

    #[test]
    fn user_falls_back_to_input_config_prompt_when_items_have_no_text() {
        let entry = json!({
            "id": "u-fallback",
            "role": "user",
            "items": [],
            "inputConfig": {
                "prompt": "  fallback prompt  ",
                "mcpServerIds": ["hidden"]
            }
        });
        let msgs = project(&entry);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].body, "fallback prompt");
        assert!(!msgs[0].body.contains("hidden"));
    }

    #[test]
    fn assistant_excludes_reasoning_tools_and_permissions_and_supports_append() {
        let tool_only = json!({
            "id": "a-hidden",
            "userTurnId": "u-1",
            "role": "assistant",
            "items": [
                { "type": "thought", "text": "chain of thought" },
                { "type": "reasoning", "text": "hidden reasoning" },
                { "type": "thinking", "text": "hidden thinking" },
                { "type": "tool_call", "title": "Bash", "rawInput": { "cmd": "env" } },
                { "type": "permission_request", "requestId": "perm-1" },
                { "type": "terminal_output", "output": "TOKEN=xyz" }
            ]
        });
        assert!(project(&tool_only).is_empty());

        let stream_v1 = json!({
            "id": "a-1",
            "userTurnId": "u-1",
            "role": "assistant",
            "items": [
                { "type": "thought", "text": "secret reasoning" },
                { "type": "text", "text": "Hello" }
            ]
        });
        let stream_v2 = json!({
            "id": "a-1",
            "userTurnId": "u-1",
            "role": "assistant",
            "items": [
                { "type": "thought", "text": "secret reasoning updated" },
                { "type": "text", "text": "Hello world" }
            ]
        });

        let m1 = project(&stream_v1);
        let m1_repeat = project(&stream_v1);
        let m2 = project(&stream_v2);
        assert_eq!(m1, m1_repeat);
        assert_eq!(m1.len(), 1);
        assert_eq!(m2.len(), 1);
        assert_eq!(m1[0].id, m2[0].id);
        assert_ne!(m1[0].version, m2[0].version);
        assert_eq!(
            super::body_chunk(&stream_v2, &m2[0].id.0, 0, m1[0].version),
            Err(Error::Stale)
        );
        assert_eq!(m2[0].body.strip_prefix(&m1[0].body), Some(" world"));
        assert_eq!(
            m2[0].detail,
            Some(RowDetail::Message {
                role: "assistant".to_string(),
                turn_id: Some("u-1".to_string()),
                truncated: false,
            })
        );
        assert!(!m2[0].body.contains("secret reasoning"));
    }

    #[test]
    fn system_entries_emit_only_safe_summaries_and_notices() {
        let completion = json!({
            "id": "sys-op",
            "role": "system",
            "items": [{
                "type": "operation_completion",
                "operationId": "op-1",
                "operationKind": "session_create",
                "completion": {
                    "type": "result",
                    "value": {
                        "items": [{
                            "status": "succeeded",
                            "label": "child",
                            "target": { "sessionId": "s-2" },
                            "output": { "text": "raw sensitive output" }
                        }]
                    }
                }
            }]
        });
        let msgs = project(&completion);
        assert_eq!(msgs.len(), 1);
        assert_eq!(
            msgs[0].body,
            "[operation_completion op-1 (session_create): result (1 succeeded); targets: child(s-2)]"
        );
        assert!(!msgs[0].body.contains("raw sensitive output"));

        let switched = json!({
            "id": "agent-switched:u-2",
            "role": "system",
            "items": [{
                "type": "system_notice",
                "name": "agent_switched",
                "meta": { "notSubmittedAcpSessionIds": ["acp-secret"] }
            }]
        });
        let msgs = project(&switched);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].body, "[agent switched]");
        assert!(!msgs[0].body.contains("acp-secret"));

        let text_notice = json!({
            "id": "sys-note",
            "role": "system",
            "items": [{ "type": "system_notice", "text": "Session resumed" }]
        });
        assert_eq!(project(&text_notice)[0].body, "Session resumed");

        let hidden_proposal = json!({
            "id": "sys-prop",
            "role": "system",
            "items": [{ "type": "system_notice", "name": "task_proposal", "meta": { "proposalId": "p1" } }]
        });
        assert!(project(&hidden_proposal).is_empty());

        let hidden_plain_system = json!({
            "id": "sys-plain",
            "role": "system",
            "items": [{ "type": "text", "text": "internal daemon note" }]
        });
        assert!(project(&hidden_plain_system).is_empty());
    }

    #[test]
    fn legacy_compact_entries_expand_to_zero_one_or_two_safe_messages() {
        let empty = json!({
            "lodyTurnId": "cmp-0",
            "userPrompt": "   ",
            "assistantBlocks": [
                { "kind": "tool_call", "tool_call_id": "tc-1", "title": "Bash", "status": "completed", "raw_input": { "secret": true } },
                { "kind": "permission_request", "request_id": "pr-1", "tool_call_id": "tc-1", "resolved_option_id": "allow" }
            ]
        });
        assert!(project(&empty).is_empty());

        let user_only = json!({
            "id": "cmp-1",
            "authorUserId": "u-secret",
            "userPrompt": "only prompt",
            "assistantBlocks": []
        });
        let msgs = project(&user_only);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].id, TurnId("cmp-1".to_string()));
        assert_eq!(msgs[0].body, "only prompt");
        assert!(!msgs[0].body.contains("u-secret"));

        let both = json!({
            "lodyTurnId": "cmp-2",
            "userPrompt": "compact question",
            "assistantBlocks": [
                { "kind": "text", "text": "part one" },
                { "kind": "tool_call", "tool_call_id": "tc-2", "title": "Read", "status": "completed", "raw_output": "secret" },
                { "kind": "permission_request", "request_id": "pr-2", "tool_call_id": "tc-2", "resolved_option_id": "deny" },
                { "kind": "text", "text": "part two" }
            ],
            "outcome": "finished"
        });
        let msgs = project(&both);
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].id, TurnId("cmp-2".to_string()));
        assert_eq!(msgs[0].body, "compact question");
        assert_eq!(
            msgs[0].detail,
            Some(RowDetail::Message {
                role: "user".to_string(),
                turn_id: Some("cmp-2".to_string()),
                truncated: false,
            })
        );
        assert_eq!(msgs[1].id, TurnId("assistant:cmp-2".to_string()));
        assert_eq!(msgs[1].body, "part one\n\npart two");
        assert_eq!(
            msgs[1].detail,
            Some(RowDetail::Message {
                role: "assistant".to_string(),
                turn_id: Some("cmp-2".to_string()),
                truncated: false,
            })
        );
        assert!(!msgs[1].body.contains("secret"));
        assert_eq!(
            body_chunk(&both, "assistant:cmp-2", 0).expect("chunk"),
            ("part one\n\npart two".to_string(), false)
        );
    }

    #[test]
    fn long_escaped_utf8_body_truncates_safely_and_chunks_losslessly() {
        let full = "你好\"\\\n🎉".repeat(6_000);
        let entry = json!({
            "id": "long-1",
            "role": "assistant",
            "userTurnId": "u-long",
            "items": [{ "type": "text", "text": full }]
        });

        let msgs = project(&entry);
        assert_eq!(msgs.len(), 1);
        let preview = &msgs[0];
        assert_eq!(
            preview.version,
            expected_version("long-1", "assistant", Some("u-long"), &full)
        );
        assert_eq!(
            preview.detail,
            Some(RowDetail::Message {
                role: "assistant".to_string(),
                turn_id: Some("u-long".to_string()),
                truncated: true,
            })
        );
        assert!(encoded_len(&preview.body, MAX_BODY_ESCAPED_BYTES as u32).is_ok());
        assert!(full.starts_with(&preview.body));

        let remainder = read_all_chunks(&entry, "long-1", preview.body.len() as u32);
        assert_eq!(format!("{}{}", preview.body, remainder), full);
        assert_eq!(read_all_chunks(&entry, "long-1", 0), full);
        assert_eq!(
            body_chunk(&entry, "long-1", full.len() as u32),
            Ok((String::new(), false))
        );
        assert_eq!(body_chunk(&entry, "missing", 0), Err(Error::InvalidRequest));
        assert_eq!(body_chunk(&entry, "long-1", 1), Err(Error::InvalidRequest));
        assert_eq!(
            body_chunk(&entry, "long-1", (full.len() + 1) as u32),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn streaming_handles_many_blocks_and_large_hidden_tool_payloads() {
        let huge_tool_blob = "X".repeat(8 * 1024);
        let mut items = Vec::with_capacity(2_500);
        let mut expected_parts = Vec::with_capacity(2_000);
        for i in 0..2_000 {
            let text = format!("block-{i}-中文\t\x01\"\\");
            expected_parts.push(text.clone());
            items.push(json!({ "type": "text", "text": text }));
            if i % 4 == 0 {
                items.push(json!({
                    "type": "tool_call",
                    "title": "Bash",
                    "rawInput": { "blob": &huge_tool_blob }
                }));
            }
        }
        items.push(json!({ "type": "image_group", "images": [] }));
        let expected = expected_parts.join("\n\n");
        let entry = json!({
            "id": "many-1",
            "role": "assistant",
            "userTurnId": "u-many",
            "items": items
        });

        let msgs = project(&entry);
        assert_eq!(msgs.len(), 1);
        let preview = &msgs[0];
        assert_eq!(
            preview.version,
            expected_version("many-1", "assistant", Some("u-many"), &expected)
        );
        assert_eq!(
            preview.detail,
            Some(RowDetail::Message {
                role: "assistant".to_string(),
                turn_id: Some("u-many".to_string()),
                truncated: true,
            })
        );
        assert!(encoded_len(&preview.body, MAX_BODY_ESCAPED_BYTES as u32).is_ok());
        assert_eq!(read_all_chunks(&entry, "many-1", 0), expected);
        assert_eq!(
            body_chunk(&entry, "many-1", expected.len() as u32),
            Ok((String::new(), false))
        );
        assert_eq!(
            body_chunk(&entry, "many-1", (expected.len() + 1) as u32),
            Err(Error::InvalidRequest)
        );

        // Legacy compact with many blocks and hidden tool calls.
        let mut blocks = Vec::with_capacity(1_500);
        let mut compact_parts = Vec::with_capacity(1_000);
        for i in 0..1_000 {
            let text = format!("cmp-block-{i}-🎉");
            compact_parts.push(text.clone());
            blocks.push(json!({ "kind": "text", "text": text }));
            if i % 2 == 0 {
                blocks.push(json!({
                    "kind": "tool_call",
                    "tool_call_id": format!("tc-{i}"),
                    "title": "Read",
                    "status": "completed",
                    "raw_output": &huge_tool_blob
                }));
            }
        }
        let compact_expected = compact_parts.join("\n\n");
        let compact = json!({
            "lodyTurnId": "cmp-many",
            "userPrompt": "go",
            "assistantBlocks": blocks
        });
        let cmsgs = project(&compact);
        assert_eq!(cmsgs.len(), 2);
        assert_eq!(
            cmsgs[1].version,
            expected_version(
                "assistant:cmp-many",
                "assistant",
                Some("cmp-many"),
                &compact_expected
            )
        );
        assert_eq!(
            read_all_chunks(&compact, "assistant:cmp-many", 0),
            compact_expected
        );
    }

    #[test]
    fn rejects_non_objects_and_unknown_roles() {
        assert!(project(&json!(null)).is_empty());
        assert!(project(&json!("hello")).is_empty());
        assert!(
            project(
                &json!({ "id": "x", "role": "tool", "items": [{ "type": "text", "text": "hi" }] })
            )
            .is_empty()
        );
        assert!(
            project(&json!({ "role": "user", "items": [{ "type": "text", "text": "no id" }] }))
                .is_empty()
        );
    }

    #[test]
    fn business_id_matches_roost_history_js_whitespace_semantics() {
        let nel_id = json!({
            "id": "\u{0085}turn-1",
            "role": "user",
            "items": [{ "type": "text", "text": "hello" }]
        });
        let nel_msgs = project(&nel_id);
        assert_eq!(nel_msgs.len(), 1);
        assert_eq!(nel_msgs[0].id, TurnId("\u{0085}turn-1".to_string()));

        let bom_only_id = json!({
            "id": "\u{FEFF}",
            "role": "user",
            "items": [{ "type": "text", "text": "hello" }]
        });
        assert!(project(&bom_only_id).is_empty());

        let bom_padded_id = json!({
            "id": "\u{FEFF}turn-2\u{FEFF}",
            "role": "user",
            "items": [{ "type": "text", "text": "hi" }]
        });
        let bom_msgs = project(&bom_padded_id);
        assert_eq!(bom_msgs.len(), 1);
        assert_eq!(bom_msgs[0].id, TurnId("turn-2".to_string()));
    }

    #[test]
    fn project_turns_keeps_non_text_assistant_turns_and_populates_scalars() {
        let tool_only = json!({
            "id": "a-tool",
            "role": "assistant",
            "userTurnId": "u-1",
            "acpTurnId": "acp-9",
            "startedAtMs": 1000,
            "endedAtMs": 2500,
            "permissionWaitMs": 300,
            "status": "finished",
            "modelId": "m-fast",
            "usage": { "inputTokens": 120, "outputTokens": 45 },
            "fileDiffs": [
                { "path": "src/lib.rs", "additions": 10, "deletions": 2, "patch": "@@ -1 +1 @@" }
            ],
            "items": [
                { "type": "thought", "text": "checking" },
                { "type": "tool_call", "id": "tc-1", "title": "Read file", "rawInput": { "p": "a" }, "rawOutput": "ok" },
                { "type": "permission_request", "id": "perm-1", "status": "pending" },
                { "type": "proposed_plan", "text": "step 1" }
            ]
        });
        assert!(project(&tool_only).is_empty());
        let rows = project_turns(&tool_only);
        assert_eq!(rows.len(), 1);
        let Some(RowDetail::Turn(detail)) = rows[0].detail.as_ref() else {
            panic!("expected Turn detail");
        };
        assert_eq!(detail.role, "assistant");
        assert_eq!(detail.user_turn_id.as_deref(), Some("u-1"));
        assert_eq!(detail.acp_turn_id.as_deref(), Some("acp-9"));
        assert_eq!(detail.started_at_ms, Some(1000));
        assert_eq!(detail.ended_at_ms, Some(2500));
        assert_eq!(detail.permission_wait_ms, Some(300));
        assert!(detail.finished);
        assert_eq!(detail.tool_call_count, 1);
        assert_eq!(detail.thought_count, 1);
        assert!(detail.has_pending_permission);
        assert!(detail.has_proposed_plan);
        assert_eq!(detail.input_tokens, Some(120));
        assert_eq!(detail.output_tokens, Some(45));
        assert_eq!(detail.file_diff_count, 1);
        assert_eq!(detail.file_diff_add, 10);
        assert_eq!(detail.file_diff_del, 2);

        let blocks =
            extract_field_text(&tool_only, "a-tool", rows[0].version, &FieldTarget::Blocks)
                .expect("blocks");
        assert!(blocks.contains("toolCall") && blocks.contains("thought"));
        let output = extract_field_text(
            &tool_only,
            "a-tool",
            rows[0].version,
            &FieldTarget::BlockDetail {
                item_index: 1,
                sub_field: BlockSubField::Output,
            },
        )
        .expect("block output");
        assert_eq!(output, r#""ok""#);
        let diffs = extract_field_text(
            &tool_only,
            "a-tool",
            rows[0].version,
            &FieldTarget::FileDiffs,
        )
        .expect("file diffs");
        assert!(diffs.contains("src/lib.rs"));

        let facts = summarize_session_facts(
            &SessionId("s-1".into()),
            &[
                json!({
                    "id": "u-1",
                    "role": "user",
                    "items": [{ "type": "text", "text": "go" }]
                }),
                tool_only,
            ],
            false,
            Sync::Local,
            Coverage::Complete,
            None,
        );
        assert_eq!(facts.turn_count, 2);
        assert_eq!(facts.last_turn_id, Some(TurnId("a-tool".into())));
        assert_eq!(facts.last_user_turn_id, Some(TurnId("u-1".into())));
        assert_eq!(facts.active_turn_id, None);
        assert_eq!(facts.latest_proposed_plan.as_deref(), Some("step 1"));
        assert_eq!(facts.pending_permission_ids, vec!["perm-1".to_string()]);
        assert_eq!(facts.edited_file_count, 1);
    }

    #[test]
    fn body_chunk_for_range_streams_multibyte_utf8_and_rejects_tiny_budget() {
        let entry = json!({
            "id": "u-utf8",
            "role": "user",
            "items": [{ "type": "text", "text": "你好世界" }]
        });
        let ver = project(&entry)[0].version;
        assert_eq!(
            body_chunk_for_range(&entry, "u-utf8", ver, 0, 2),
            Err(Error::BudgetTooSmall)
        );
        let (first, next) = body_chunk_for_range(&entry, "u-utf8", ver, 0, 4).expect("chunk 1");
        assert_eq!(first, "你");
        assert_eq!(next, Some(RangeStart::Offset(3)));
        let (second, next2) = body_chunk_for_range(&entry, "u-utf8", ver, 3, 20).expect("chunk 2");
        assert_eq!(second, "好世界");
        assert_eq!(next2, None);
        assert_eq!(
            body_chunk_for_range(&entry, "u-utf8", Revision(ver.0.wrapping_add(1)), 0, 20),
            Err(Error::Stale)
        );
    }

    #[test]
    fn extract_safe_blocks_preserves_display_metadata_without_leaking_host_paths_and_parses_rfc3339()
     {
        let entry = json!({
            "id": "u-attach",
            "role": "user",
            "timestamp": "2026-01-01T00:00:00.000Z",
            "items": [
                { "type": "text", "text": "check attachment" },
                {
                    "type": "local_attachment",
                    "machineId": "m-local",
                    "path": "/Users/secret/private/steer-note.txt",
                    "kind": "file",
                    "fileName": "steer-note.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 42
                },
                {
                    "type": "image_group",
                    "images": [
                        { "imageId": "img-1", "name": "shot.png", "mimeType": "image/png", "sizeBytes": 128 },
                        { "imageId": "img-2", "fileName": "shot-2.png", "mimeType": "image/png", "sizeBytes": 256, "width": 640, "height": 480 }
                    ]
                }
            ]
        });
        let rows = project_turns(&entry);
        assert_eq!(rows.len(), 1);
        let Some(RowDetail::Turn(detail)) = rows[0].detail.as_ref() else {
            panic!("expected Turn detail");
        };
        assert_eq!(detail.timestamp_ms, Some(1_767_225_600_000));

        let blocks_raw =
            extract_field_text(&entry, "u-attach", rows[0].version, &FieldTarget::Blocks)
                .expect("blocks");
        assert!(
            !blocks_raw.contains("/Users/secret"),
            "blocks must never leak host filesystem paths"
        );
        let blocks: Vec<Value> = serde_json::from_str(&blocks_raw).expect("valid blocks json");
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0]["kind"], "markdown");
        assert_eq!(blocks[0]["text"], "check attachment");
        assert_eq!(blocks[1]["kind"], "media");
        assert_eq!(blocks[1]["mediaKind"], "file");
        assert_eq!(blocks[1]["sourceKind"], "local_attachment");
        assert_eq!(blocks[1]["machineId"], "m-local");
        assert_eq!(blocks[1]["name"], "steer-note.txt");
        assert_eq!(blocks[1]["mimeType"], "text/plain");
        assert_eq!(blocks[1]["sizeBytes"], 42);
        assert!(blocks[1].get("transport").is_none());
        assert_eq!(blocks[2]["kind"], "image_group");
        assert_eq!(blocks[2]["images"][0]["imageId"], "img-1");
        assert_eq!(blocks[2]["images"][0]["fileName"], "shot.png");
        assert_eq!(blocks[2]["images"][1]["imageId"], "img-2");
        assert_eq!(blocks[2]["images"][1]["fileName"], "shot-2.png");
        assert_eq!(blocks[2]["images"][1]["width"], 640);
        assert_eq!(blocks[2]["images"][1]["height"], 480);
    }

    #[test]
    fn extract_safe_blocks_emits_bounded_media_scalars_without_fabricating_local_transport() {
        let entry = json!({
            "id": "u-media",
            "role": "user",
            "items": [
                {
                    "type": "file",
                    "fileId": "file-r2-1",
                    "fileName": "report.pdf",
                    "mimeType": "application/pdf",
                    "sizeBytes": 1024,
                    "transport": "r2",
                    "sha256": "deadbeef",
                    "uploadedAt": "2026-01-01T00:00:00.000Z",
                    "textPreview": true
                },
                {
                    "type": "file",
                    "id": "file-no-transport",
                    "name": "legacy.txt",
                    "sizeBytes": 12
                },
                {
                    "type": "local_attachment",
                    "attachmentId": "att-local-1",
                    "kind": "file",
                    "fileName": "pending.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 55,
                    "transport": "local",
                    "machineId": "m-1",
                    "uploadedAt": 1735689600000u64,
                    "textPreview": false
                }
            ]
        });
        let rows = project_turns(&entry);
        let blocks_raw =
            extract_field_text(&entry, "u-media", rows[0].version, &FieldTarget::Blocks)
                .expect("blocks");
        let blocks: Vec<Value> = serde_json::from_str(&blocks_raw).expect("valid blocks json");
        assert_eq!(blocks.len(), 3);

        assert_eq!(blocks[0]["sourceKind"], "file");
        assert_eq!(blocks[0]["id"], "file-r2-1");
        assert_eq!(blocks[0]["transport"], "r2");
        assert_eq!(blocks[0]["sha256"], "deadbeef");
        assert_eq!(blocks[0]["uploadedAt"], "2026-01-01T00:00:00.000Z");
        assert_eq!(blocks[0]["textPreview"], true);
        assert!(blocks[0].get("machineId").is_none());

        assert_eq!(blocks[1]["sourceKind"], "file");
        assert_eq!(blocks[1]["id"], "file-no-transport");
        assert!(
            blocks[1].get("transport").is_none(),
            "committed file block must never fabricate transport: local"
        );

        assert_eq!(blocks[2]["sourceKind"], "local_attachment");
        assert_eq!(blocks[2]["id"], "att-local-1");
        assert_eq!(blocks[2]["transport"], "local");
        assert_eq!(blocks[2]["machineId"], "m-1");
        assert_eq!(blocks[2]["uploadedAt"], 1735689600000u64);
        assert_eq!(blocks[2]["textPreview"], false);
    }

    #[test]
    fn slice_entry_range_respects_envelope_and_json_escaping_across_multichunk_body_and_blocks() {
        use lody_app_protocol::next::{RangeQuery, RangeWindow, WorkspaceId};

        let uuid_id = "11111111-2222-4333-8444-555555555555";
        let full_body = format!(
            "prefix-{}🧭-\"quoted\"\\path\n{}",
            "a".repeat(20_000),
            "b".repeat(20_000)
        );
        let entry = json!({
            "id": uuid_id,
            "role": "assistant",
            "items": [
                { "type": "text", "text": full_body },
                {
                    "type": "tool_call",
                    "toolCallId": "tc-escape-1",
                    "title": "Inspect \"quoted\" workspace",
                    "kind": "read",
                    "status": "completed"
                }
            ]
        });
        let ver = project_turns(&entry)[0].version;

        // Multi-chunk Body with UUID id at bytes = 16_384 and 32_768 must always satisfy validated_len.
        for window_bytes in [16_384u32, 32_768u32] {
            let mut assembled = String::new();
            let mut offset = 0u64;
            let mut chunks = 0usize;
            loop {
                let req = RangeRead {
                    query: RangeQuery {
                        workspace_id: WorkspaceId("lw_range".to_owned()),
                        session_id: SessionId("s-range".to_owned()),
                        id: TurnId(uuid_id.to_owned()),
                        version: ver,
                        field: FieldTarget::Body,
                    },
                    range: RangeWindow {
                        start: RangeStart::Offset(offset),
                        rows: None,
                        bytes: window_bytes,
                    },
                };
                let slice = slice_entry_range(ScopeId(7), &entry, &req).expect("body chunk");
                assert!(slice.validated_len(u32::MAX, &req.range).is_ok());
                assert!(!slice.data.is_empty());
                assembled.push_str(&slice.data);
                chunks += 1;
                match slice.next {
                    Some(RangeStart::Offset(next)) => {
                        assert_eq!(next, assembled.len() as u64);
                        offset = next;
                    }
                    Some(RangeStart::Cursor(_)) => panic!("unexpected cursor"),
                    None => break,
                }
                assert!(chunks < 8, "body chunking must terminate promptly");
            }
            assert!(
                chunks >= 2,
                "window_bytes={window_bytes} should exercise multi-chunk body streaming"
            );
            assert_eq!(assembled, full_body);
        }

        // Quote-heavy Blocks JSON at tight bytes = 256 must stream cleanly without BudgetTooSmall.
        let blocks_entry = json!({
            "id": uuid_id,
            "role": "assistant",
            "items": [
                { "type": "text", "text": "Inspect \"quoted\" \\path\nline2" },
                {
                    "type": "tool_call",
                    "toolCallId": "tc-escape-1",
                    "title": "Inspect \"quoted\" workspace",
                    "kind": "read",
                    "status": "completed"
                }
            ]
        });
        let blocks_ver = project_turns(&blocks_entry)[0].version;
        let mut blocks_raw = String::new();
        let mut offset = 0u64;
        let mut block_chunks = 0usize;
        loop {
            let req = RangeRead {
                query: RangeQuery {
                    workspace_id: WorkspaceId("lw_range".to_owned()),
                    session_id: SessionId("s-range".to_owned()),
                    id: TurnId(uuid_id.to_owned()),
                    version: blocks_ver,
                    field: FieldTarget::Blocks,
                },
                range: RangeWindow {
                    start: RangeStart::Offset(offset),
                    rows: None,
                    bytes: 256,
                },
            };
            let slice = slice_entry_range(ScopeId(7), &blocks_entry, &req).expect("blocks chunk");
            assert!(slice.validated_len(u32::MAX, &req.range).is_ok());
            assert!(!slice.data.is_empty());
            blocks_raw.push_str(&slice.data);
            block_chunks += 1;
            match slice.next {
                Some(RangeStart::Offset(next)) => {
                    assert_eq!(next, blocks_raw.len() as u64);
                    offset = next;
                }
                Some(RangeStart::Cursor(_)) => panic!("unexpected cursor"),
                None => break,
            }
            assert!(block_chunks < 32, "blocks chunking must terminate promptly");
        }
        assert!(
            block_chunks >= 2,
            "bytes=256 must span multiple block slices"
        );
        let parsed: Vec<Value> = serde_json::from_str(&blocks_raw).expect("valid blocks json");
        assert!(parsed.iter().any(|item| item["id"] == "tc-escape-1"));
    }

    #[test]
    fn queue_revision_id_changes_turn_version_and_empty_assistant_preserves_user_turn_id() {
        let base_user = json!({
            "id": "u-queued-1",
            "role": "user",
            "status": "pending",
            "read": false,
            "items": [{ "type": "text", "text": "follow-up" }],
        });
        let mut with_rev = base_user.clone();
        with_rev["queueRevisionId"] = json!("qr1:rev-1");
        let mut with_rev_2 = base_user.clone();
        with_rev_2["queueRevisionId"] = json!("qr1:rev-2");

        let v0 = project_turns(&base_user)[0].version;
        let v1 = project_turns(&with_rev)[0].version;
        let v2 = project_turns(&with_rev_2)[0].version;
        assert_ne!(v0, v1, "adding queueRevisionId must advance turn version");
        assert_ne!(v1, v2, "updating queueRevisionId must advance turn version");

        let empty_assistant = json!({
            "id": "a-empty-1",
            "role": "assistant",
            "userTurnId": "u-queued-1",
            "finished": false,
            "items": [],
        });
        let rows = project_turns(&empty_assistant);
        assert_eq!(rows.len(), 1);
        match rows[0].detail.as_ref() {
            Some(RowDetail::Turn(detail)) => {
                assert_eq!(detail.role, "assistant");
                assert_eq!(detail.user_turn_id.as_deref(), Some("u-queued-1"));
                assert!(!detail.finished);
            }
            other => panic!("expected TurnSummaryDetail, got {other:?}"),
        }
    }
}

#[cfg(test)]
#[path = "next_message_parity_tests.rs"]
mod parity_tests;
