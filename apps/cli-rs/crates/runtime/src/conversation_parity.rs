//! Conversation-visible parity helpers matching TS `apps/cli/src/lib/message-handler.ts`:
//! - Goal updates and clears in history (`:1989-2045`, `history-actions.ts:223-263`)
//! - `agent_warning` notices (`:14334-14379`, `history-actions.ts:330-343`)
//! - Prompt suggestions contract (`lib/loro/prompt-suggestions.ts`, plaintext only)
//! - Out-of-turn visible output unread marker (`:6736-6754`, `:7370-7389`)
//! - Structured `code` and readable message for `chat_failed` (`:2151-2187`, `ai.ts:1621`)
//! - `session.turn.completed` plugin event (`:7876-7908`, `session-turn-events.ts:63-98`)

use crate::plugin_worker::PluginWorkerSupervisor;
use lody_ports::{
    AcpInboundEvent, ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    IdGeneratorPort, LoroMetaSessionInfo, LoroSessionDocMutation, WorkspaceId,
};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

pub(crate) const PROMPT_SUGGESTION_MAX_TEXT_LEN: usize = 16_384;
pub(crate) const PROMPT_SUGGESTION_MAX_SESSIONS: usize = 256;
#[allow(dead_code)]
pub(crate) const PROMPT_SUGGESTION_TTL_MS: u64 = 24 * 60 * 60 * 1000;

/// Returns `true` only when the next `latestGoal` meta value differs from the current one.
/// Repo meta is expensive sync state, so callers skip writes when unchanged.
pub(crate) fn goal_meta_changed(current: Option<&Value>, next: &Value) -> bool {
    current != Some(next)
}

fn is_roost_from_meta(
    dp: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> bool {
    dp.read_session_meta_fields_map(workspace_id, session_id)
        .ok()
        .flatten()
        .and_then(|m| {
            m.get("historyBackend")
                .and_then(Value::as_str)
                .map(|s| s == "roost")
        })
        .unwrap_or(false)
}

/// Persists a goal snapshot into session history (Loro or Roost) using TS `upsert-goal`
/// semantics: replaces an existing goal item for the same `threadId` in place, drops
/// cleared goal items, or appends to `target_turn_id` / last unfinished assistant entry /
/// a new assistant fallback entry.
#[allow(clippy::too_many_arguments)]
pub(crate) fn upsert_goal_in_history(
    dp: &Arc<dyn DataPlaneSyncPort>,
    push_sink: Option<&Arc<dyn DataPlanePushSink>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    goal: &Value,
    target_turn_id: Option<&str>,
    fallback_id: &str,
    timestamp_iso: &str,
) {
    let is_roost = is_roost_from_meta(dp, workspace_id, session_id);
    if dp
        .mutate_loro_session_doc(
            workspace_id,
            session_id,
            is_roost,
            &LoroSessionDocMutation::UpsertThreadGoal {
                goal: goal.clone(),
                target_turn_id: target_turn_id.map(ToOwned::to_owned),
                fallback_id: fallback_id.to_owned(),
                timestamp: timestamp_iso.to_owned(),
            },
        )
        .ok()
        .flatten()
        .is_some()
        && let Some(sink) = push_sink
    {
        sink.notify_room_updated(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        );
    }
}

/// Marks matching `threadId` goal items in session history as `status: "cleared"`.
pub(crate) fn clear_goal_in_history(
    dp: &Arc<dyn DataPlaneSyncPort>,
    push_sink: Option<&Arc<dyn DataPlanePushSink>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    thread_id: &str,
    updated_at_ms: u64,
) {
    let is_roost = is_roost_from_meta(dp, workspace_id, session_id);
    if dp
        .mutate_loro_session_doc(
            workspace_id,
            session_id,
            is_roost,
            &LoroSessionDocMutation::ClearThreadGoal {
                thread_id: thread_id.to_owned(),
                updated_at: updated_at_ms,
            },
        )
        .ok()
        .flatten()
        .is_some()
        && let Some(sink) = push_sink
    {
        sink.notify_room_updated(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        );
    }
}

/// Records an `agent_warning` system notice matching TS `message-handler.ts:14334-14379`.
/// When `notice_id` is `None`, dedupes by existing `agent_warning` with the same `message`.
#[allow(clippy::too_many_arguments, dead_code)]
pub(crate) fn record_agent_warning(
    dp: &Arc<dyn DataPlaneSyncPort>,
    push_sink: Option<&Arc<dyn DataPlanePushSink>>,
    clock: &Arc<dyn ClockPort>,
    ids: &Arc<dyn IdGeneratorPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    message: &str,
    source: Option<&str>,
    branch: Option<&str>,
    notice_id: Option<&str>,
) -> bool {
    let msg = message.trim();
    if msg.is_empty() {
        return false;
    }
    if notice_id.is_none() {
        let existing = if is_roost {
            dp.roost_read_raw_entries(workspace_id, session_id)
        } else {
            dp.read_loro_session_history_entries(workspace_id, session_id)
        };
        if let Ok(entries) = existing
            && entries.iter().any(|entry| {
                entry
                    .get("items")
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items.iter().any(|item| {
                            item.get("type").and_then(Value::as_str) == Some("system_notice")
                                && item.get("name").and_then(Value::as_str) == Some("agent_warning")
                                && item
                                    .get("meta")
                                    .and_then(|m| m.get("message"))
                                    .and_then(Value::as_str)
                                    == Some(msg)
                        })
                    })
            })
        {
            return false;
        }
    }
    let id = notice_id
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("agent-warning-{}", ids.next_uuid()));
    let mut meta = Map::new();
    meta.insert("message".to_owned(), json!(msg));
    if let Some(src) = source.filter(|s| !s.is_empty()) {
        meta.insert("source".to_owned(), json!(src));
    }
    if let Some(br) = branch.filter(|s| !s.is_empty()) {
        meta.insert("branch".to_owned(), json!(br));
    }
    let timestamp = clock.now_iso_utc();
    let entry = json!({
        "id": id,
        "role": "system",
        "timestamp": timestamp,
        "fileDiff": [],
        "items": [{
            "type": "system_notice",
            "name": "agent_warning",
            "meta": Value::Object(meta.clone()),
        }]
    });
    let written = if is_roost {
        dp.roost_upsert_raw_entry(workspace_id, session_id, &entry)
            .is_ok()
    } else if notice_id.is_some() {
        dp.mutate_loro_session_doc(
            workspace_id,
            session_id,
            false,
            &LoroSessionDocMutation::UpsertTurnSystemNotice {
                notice_id: id,
                user_turn_id: None,
                timestamp,
                name: "agent_warning".to_owned(),
                meta: Value::Object(meta),
            },
        )
        .is_ok()
    } else {
        dp.mutate_loro_session_doc(
            workspace_id,
            session_id,
            false,
            &LoroSessionDocMutation::UpsertSystemNotice {
                notice_id: id,
                entry,
                before_turn_id: None,
            },
        )
        .is_ok()
    };
    if written && let Some(sink) = push_sink {
        sink.notify_room_updated(
            &workspace_id.0,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
        );
    }
    written
}

fn encode_uri_component(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(byte as char),
            _ => {
                out.push('%');
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 0x0f) as usize] as char);
            }
        }
    }
    out
}

/// In-memory prompt suggestion store enforcing TS `packages/shared/src/prompt-suggestions.ts`
/// contract fields, length bounds, LRU cap (256 sessions), and plaintext-only restriction.
pub(crate) struct PromptSuggestionStore {
    entries: Mutex<VecDeque<(String, Value)>>,
}

impl Default for PromptSuggestionStore {
    fn default() -> Self {
        Self {
            entries: Mutex::new(VecDeque::new()),
        }
    }
}

impl PromptSuggestionStore {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn publish(
        &self,
        workspace_encrypted: bool,
        machine_id: &str,
        session_id: &str,
        source_turn_id: Option<&str>,
        suggestion_id: Option<&str>,
        result_type: &str,
        text: Option<&str>,
    ) -> Option<(String, Value)> {
        if workspace_encrypted
            || machine_id.is_empty()
            || machine_id.len() > 256
            || session_id.is_empty()
            || session_id.len() > 256
            || source_turn_id.is_some_and(|s| s.len() > 256)
            || suggestion_id.is_some_and(|s| s.len() > 256)
        {
            return None;
        }
        let result = match result_type {
            "completed" => {
                if text.is_some_and(|t| t.len() > PROMPT_SUGGESTION_MAX_TEXT_LEN) {
                    return None;
                }
                match text {
                    Some(t) => json!({ "type": "completed", "text": t }),
                    None => json!({ "type": "completed", "text": null }),
                }
            }
            "failed" => json!({ "type": "failed" }),
            _ => return None,
        };
        let mut obj = Map::new();
        obj.insert("machineId".to_owned(), json!(machine_id));
        obj.insert("sessionId".to_owned(), json!(session_id));
        if let Some(st) = source_turn_id.filter(|s| !s.is_empty()) {
            obj.insert("sourceTurnId".to_owned(), json!(st));
        }
        if let Some(sg) = suggestion_id.filter(|s| !s.is_empty()) {
            obj.insert("suggestionId".to_owned(), json!(sg));
        }
        obj.insert("result".to_owned(), result);
        let value = Value::Object(obj);
        let key = format!(
            "{}:{}",
            encode_uri_component(machine_id),
            encode_uri_component(session_id)
        );
        let mut entries = self.entries.lock();
        entries.retain(|(k, _)| k != &key);
        while entries.len() >= PROMPT_SUGGESTION_MAX_SESSIONS {
            drop(entries.pop_front());
        }
        entries.push_back((key.clone(), value.clone()));
        Some((key, value))
    }

    #[cfg(test)]
    fn get(&self, key: &str) -> Option<Value> {
        self.entries
            .lock()
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
    }
}

/// Matches TS `shouldMarkSessionUnread` (`message-handler.ts:6736-6754`):
/// only `agent_message_chunk` marks an idle session unread.
pub(crate) fn should_mark_session_unread(ev: &AcpInboundEvent) -> bool {
    matches!(ev, AcpInboundEvent::MessageChunk { .. })
}

/// Updates `lastMessageAt` on an idle session for out-of-turn visible output,
/// writing only when `now_ms` strictly advances the stored value.
pub(crate) fn maybe_mark_out_of_turn_unread(
    dp: &Arc<dyn DataPlaneSyncPort>,
    push_sink: Option<&Arc<dyn DataPlanePushSink>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_idle: bool,
    has_active_presence: bool,
    now_ms: u64,
) -> bool {
    if !is_idle || has_active_presence {
        return false;
    }
    let current = dp
        .read_session_meta_fields_map(workspace_id, session_id)
        .ok()
        .flatten()
        .and_then(|m| {
            m.get("lastMessageAt")
                .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f as u64)))
        });
    if current.is_some_and(|prev| prev >= now_ms) {
        return false;
    }
    let mut fields = BTreeMap::new();
    fields.insert("lastMessageAt".to_owned(), json!(now_ms));
    if dp
        .update_loro_session_meta_fields(workspace_id, session_id, &fields)
        .is_ok()
    {
        if let Some(sink) = push_sink {
            sink.notify_room_updated(&workspace_id.0, DataPlaneRoom::Meta);
        }
        return true;
    }
    false
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ClassifiedChatFailure {
    pub(crate) reason: String,
    pub(crate) code: Option<&'static str>,
    pub(crate) message: String,
}

fn strip_internal_failure_prefix(message: &str) -> String {
    let trimmed = message.trim();
    for prefix in [
        "auth_required",
        "session_not_found",
        "install_runtime:",
        "install_node:",
        "reinstall_lody:",
        "fix_config:",
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            if prefix.ends_with(':') {
                let cleaned = rest.trim();
                if !cleaned.is_empty() {
                    return cleaned.to_owned();
                }
            } else if let Some(after_paren) = rest.trim_start().strip_prefix('(')
                && let Some((_, tail)) = after_paren.split_once("):")
            {
                let cleaned = tail.trim();
                if !cleaned.is_empty() {
                    return cleaned.to_owned();
                }
            } else if let Some(tail) = rest.strip_prefix(':') {
                let cleaned = tail.trim();
                if !cleaned.is_empty() {
                    return cleaned.to_owned();
                }
            }
        }
    }
    trimmed.to_owned()
}

/// Maps raw Rust/ACP reason & message text onto TS `ChatFailedReason`, `ChatFailedCode`,
/// and a readable message without raw internal prefixes (`auth_required (...): `, etc.).
pub(crate) fn classify_chat_failed_notice(reason: &str, message: &str) -> ClassifiedChatFailure {
    let lower = message.to_ascii_lowercase();
    let code = if lower.contains("git executable not found")
        || lower.contains("git_executable_not_found")
    {
        Some("git_executable_not_found")
    } else if lower.contains("antigravity_verification_required")
        || (lower.contains("antigravity") && lower.contains("verification required"))
    {
        Some("antigravity_verification_required")
    } else {
        None
    };

    let mapped_reason = if lower.contains("billing")
        || lower.contains("insufficient balance")
        || lower.contains("insufficient credits")
        || lower.contains("credit balance")
    {
        "acp_billing_exhausted"
    } else if lower.contains("auth_required")
        || lower.contains("authentication required")
        || lower.contains("not authenticated")
        || lower.contains("please sign in")
        || code == Some("antigravity_verification_required")
    {
        "acp_auth_required"
    } else if lower.contains("overloaded") {
        "acp_provider_overloaded"
    } else if lower.contains("quota exceeded") || lower.contains("quota exhausted") {
        "acp_quota_exhausted"
    } else if lower.contains("session storage") && lower.contains("incompatible") {
        "acp_session_storage_incompatible"
    } else if lower.contains("disconnected") || lower.contains("session_not_found") {
        "agent_disconnected"
    } else if lower.contains("resource not found") {
        "acp_resource_not_found"
    } else if lower.contains("request cancelled") || lower.contains("request canceled") {
        "acp_request_cancelled"
    } else if lower.contains("method not found") {
        "acp_method_not_found"
    } else if lower.contains("invalid params") {
        "acp_invalid_params"
    } else if lower.contains("invalid request") {
        "acp_invalid_request"
    } else if lower.contains("parse error") {
        "acp_parse_error"
    } else if lower.contains("upstream") && lower.contains("api error") {
        "acp_upstream_api_error"
    } else if lower.contains("internal error") {
        "acp_internal_error"
    } else {
        reason
    };

    ClassifiedChatFailure {
        reason: mapped_reason.to_owned(),
        code,
        message: strip_internal_failure_prefix(message),
    }
}

/// Builds the `items[0].meta` object stored for a `chat_failed` system notice.
pub(crate) fn build_chat_failed_meta(reason: &str, message: &str) -> Value {
    let classified = classify_chat_failed_notice(reason, message);
    let mut obj = Map::new();
    obj.insert("reason".to_owned(), json!(classified.reason));
    if let Some(code) = classified.code {
        obj.insert("code".to_owned(), json!(code));
    }
    obj.insert("message".to_owned(), json!(classified.message));
    Value::Object(obj)
}

/// Builds TS `session.turn.completed` plugin event frame (`session-turn-events.ts:63-98`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_turn_completed_plugin_event(
    workspace_id: &str,
    local_machine_id: &str,
    local_user_id: &str,
    meta: &LoroMetaSessionInfo,
    session_id: &str,
    turn_id: &str,
    user_turn_id: Option<&str>,
    ended_at: u64,
    started_ms: Option<u64>,
    stop_reason: &str,
    agent_role_id: Option<&str>,
) -> Option<Value> {
    if meta.session_id != session_id
        || meta.machine_id != local_machine_id
        || meta.owner_user_id.as_deref() != Some(local_user_id)
        || meta.is_archived
    {
        return None;
    }
    let project_id = if meta.project_kind.as_deref() == Some("local") {
        meta.local_project_id.as_deref().filter(|s| !s.is_empty())
    } else {
        None
    };
    let workspace = json!({ "workspaceId": workspace_id });
    let machine = json!({ "workspaceId": workspace_id, "machineId": local_machine_id });
    let project = project_id.map(|pid| {
        json!({ "workspaceId": workspace_id, "machineId": local_machine_id, "projectId": pid })
    });
    let session = match project_id {
        Some(pid) => json!({
            "workspaceId": workspace_id,
            "machineId": local_machine_id,
            "projectId": pid,
            "sessionId": session_id,
        }),
        None => json!({
            "workspaceId": workspace_id,
            "machineId": local_machine_id,
            "sessionId": session_id,
        }),
    };
    let mut payload = Map::new();
    payload.insert("workspace".to_owned(), workspace);
    payload.insert("machine".to_owned(), machine);
    payload.insert("session".to_owned(), session);
    if let Some(proj) = project {
        payload.insert("project".to_owned(), proj);
    }
    payload.insert("turnId".to_owned(), json!(turn_id));
    if let Some(utid) = user_turn_id.filter(|s| !s.is_empty()) {
        payload.insert("userTurnId".to_owned(), json!(utid));
    }
    payload.insert("stopReason".to_owned(), json!(stop_reason));
    if let Some(role) = agent_role_id.filter(|s| !s.is_empty()) {
        payload.insert("agentRoleId".to_owned(), json!(role));
    }
    if let Some(start) = started_ms
        && ended_at >= start
    {
        payload.insert("durationMs".to_owned(), json!(ended_at - start));
    }
    let event_id = json!(["session.turn.completed", session_id, turn_id, ended_at]).to_string();
    Some(json!({
        "type": "event",
        "eventType": "session.turn.completed",
        "eventId": event_id,
        "payload": Value::Object(payload),
    }))
}

/// Emits `session.turn.completed` from a `LoroTurnSettlement` when the finished assistant
/// entry exists in history with a numeric `endedAt` and the plugin worker is already alive.
pub(crate) fn maybe_emit_turn_completed_from_settlement(
    worker: &PluginWorkerSupervisor,
    dp: &Arc<dyn DataPlaneSyncPort>,
    local_machine_id: &str,
    local_user_id: &str,
    settlement: &crate::loro_session_runner::LoroTurnSettlement,
) {
    let Ok(Some(fields)) =
        dp.read_session_meta_fields_map(&settlement.workspace_id, &settlement.session_id)
    else {
        return;
    };
    let is_roost = fields.get("historyBackend").and_then(Value::as_str) == Some("roost");
    let entries = if is_roost {
        dp.roost_read_raw_entries(&settlement.workspace_id, &settlement.session_id)
    } else {
        dp.read_loro_session_history_entries(&settlement.workspace_id, &settlement.session_id)
    };
    let Ok(entries) = entries else {
        return;
    };
    let Some(assistant_entry) = entries.iter().rev().find(|e| {
        e.get("id").and_then(Value::as_str) == Some(settlement.assistant_id.as_str())
            && e.get("role").and_then(Value::as_str) == Some("assistant")
            && e.get("finished").and_then(Value::as_bool) == Some(true)
    }) else {
        return;
    };
    let Some(ended_at) = assistant_entry
        .get("endedAt")
        .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f as u64)))
    else {
        return;
    };
    let started_ms = assistant_entry
        .get("startedAt")
        .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f as u64)))
        .or_else(|| {
            assistant_entry
                .get("timestamp")
                .and_then(Value::as_str)
                .and_then(|ts| chrono::DateTime::parse_from_rfc3339(ts).ok())
                .and_then(|dt| u64::try_from(dt.timestamp_millis()).ok())
        });
    let user_turn_id = assistant_entry
        .get("userTurnId")
        .and_then(Value::as_str)
        .or_else(|| settlement.turn_ids.first().map(String::as_str));
    let agent_role_id = fields.get("agentRoleId").and_then(Value::as_str);
    let stop_reason = if settlement.cancelled {
        "cancelled"
    } else if settlement.succeeded {
        "end_turn"
    } else {
        "error"
    };
    let meta = LoroMetaSessionInfo {
        session_id: fields
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(&settlement.session_id)
            .to_owned(),
        machine_id: fields
            .get("machineId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        owner_user_id: fields
            .get("userId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        agent_config_id: None,
        cli_type: String::new(),
        agent_type: String::new(),
        project_kind: fields
            .get("project")
            .and_then(|p| p.get("kind"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        local_project_id: fields
            .get("project")
            .and_then(|p| p.get("localProjectId"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
        local_project_path: None,
        use_worktree: false,
        is_worktree: false,
        project_branch: None,
        base_branch: None,
        branch_name: None,
        parent_session_id: None,
        repo_full_name: None,
        gitlab_base_url: None,
        gitlab_repo_path: None,
        acp_session_id: None,
        history_backend: None,
        message_queue_updated_at: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        processing_user_msg_id: None,
        last_canceled_turn: None,
        is_archived: fields
            .get("isArchived")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        is_deleted: fields
            .get("isDeleted")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    };
    emit_turn_completed_plugin_event(
        worker,
        &settlement.workspace_id.0,
        local_machine_id,
        local_user_id,
        &meta,
        &settlement.session_id,
        &settlement.assistant_id,
        user_turn_id,
        ended_at,
        started_ms,
        stop_reason,
        agent_role_id,
    );
}

/// Emits `session.turn.completed` to the live plugin worker if one is already running.
#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_turn_completed_plugin_event(
    worker: &PluginWorkerSupervisor,
    workspace_id: &str,
    local_machine_id: &str,
    local_user_id: &str,
    meta: &LoroMetaSessionInfo,
    session_id: &str,
    turn_id: &str,
    user_turn_id: Option<&str>,
    ended_at: u64,
    started_ms: Option<u64>,
    stop_reason: &str,
    agent_role_id: Option<&str>,
) {
    if let Some(frame) = build_turn_completed_plugin_event(
        workspace_id,
        local_machine_id,
        local_user_id,
        meta,
        session_id,
        turn_id,
        user_turn_id,
        ended_at,
        started_ms,
        stop_reason,
        agent_role_id,
    ) {
        worker.emit_session_event_if_alive(&frame);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{
        DataPlaneDelta, DataPlaneSyncResult, LoroSessionDocMutation, PortResult,
        SequentialIdGenerator, VirtualClock,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct MockDp {
        meta: Mutex<BTreeMap<String, Value>>,
        meta_writes: AtomicUsize,
        entries: Mutex<Vec<Value>>,
        mutations: Mutex<Vec<LoroSessionDocMutation>>,
    }

    impl Default for MockDp {
        fn default() -> Self {
            Self {
                meta: Mutex::new(BTreeMap::new()),
                meta_writes: AtomicUsize::new(0),
                entries: Mutex::new(Vec::new()),
                mutations: Mutex::new(Vec::new()),
            }
        }
    }

    impl DataPlaneSyncPort for MockDp {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }

        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn read_session_meta_fields_map(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Option<Map<String, Value>>> {
            Ok(Some(
                self.meta
                    .lock()
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            ))
        }

        fn update_loro_session_meta_fields(
            &self,
            _: &WorkspaceId,
            _: &str,
            fields: &BTreeMap<String, Value>,
        ) -> PortResult<()> {
            self.meta_writes.fetch_add(1, Ordering::SeqCst);
            let mut m = self.meta.lock();
            for (k, v) in fields {
                m.insert(k.clone(), v.clone());
            }
            Ok(())
        }

        fn read_loro_session_history_entries(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Vec<Value>> {
            Ok(self.entries.lock().clone())
        }

        fn mutate_loro_session_doc(
            &self,
            _: &WorkspaceId,
            _: &str,
            _is_roost: bool,
            mutation: &LoroSessionDocMutation,
        ) -> PortResult<Option<String>> {
            self.mutations.lock().push(mutation.clone());
            Ok(Some("ok".to_owned()))
        }

        fn roost_upsert_raw_entry(
            &self,
            _: &WorkspaceId,
            _: &str,
            entry: &Value,
        ) -> PortResult<()> {
            self.entries.lock().push(entry.clone());
            Ok(())
        }
    }

    #[test]
    fn goal_meta_skips_unchanged_and_records_history() {
        let g =
            json!({ "type": "goal", "threadId": "th_1", "objective": "Ship", "status": "active" });
        assert!(!goal_meta_changed(Some(&g), &g));
        assert!(goal_meta_changed(None, &g));
        let dp_raw = Arc::new(MockDp::default());
        let dp: Arc<dyn DataPlaneSyncPort> = dp_raw.clone();
        let ws = WorkspaceId("ws_1".to_owned());
        upsert_goal_in_history(
            &dp,
            None,
            &ws,
            "s_1",
            &g,
            Some("a_1"),
            "fb_1",
            "2026-01-01T00:00:00Z",
        );
        clear_goal_in_history(&dp, None, &ws, "s_1", "th_1", 1_700_000_000_000);
        assert_eq!(dp_raw.mutations.lock().len(), 2);
    }

    #[test]
    fn agent_warning_dedupes_by_message_and_upserts_by_notice_id() {
        let dp_raw = Arc::new(MockDp::default());
        dp_raw.entries.lock().push(json!({
            "id": "w_1",
            "role": "system",
            "items": [{ "type": "system_notice", "name": "agent_warning", "meta": { "message": "dup msg" } }]
        }));
        let dp: Arc<dyn DataPlaneSyncPort> = dp_raw.clone();
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_000));
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::new(1));
        let ws = WorkspaceId("ws_1".to_owned());

        // Same message without noticeId is deduped.
        assert!(!record_agent_warning(
            &dp, None, &clock, &ids, &ws, "s_1", false, "dup msg", None, None, None
        ));
        // Same message WITH explicit noticeId upserts.
        assert!(record_agent_warning(
            &dp,
            None,
            &clock,
            &ids,
            &ws,
            "s_1",
            false,
            "dup msg",
            Some("runtime"),
            Some("main"),
            Some("turn-1-warn")
        ));
        // Distinct message appends.
        assert!(record_agent_warning(
            &dp, None, &clock, &ids, &ws, "s_1", false, "new msg", None, None, None
        ));
        assert_eq!(dp_raw.mutations.lock().len(), 2);
    }

    #[test]
    fn prompt_suggestions_enforce_contract_and_plaintext_only() {
        let store = PromptSuggestionStore::default();
        assert!(
            store
                .publish(true, "m_1", "s_1", None, None, "completed", Some("secret"))
                .is_none()
        );
        let (key, val) = store
            .publish(
                false,
                "m/1",
                "s 1",
                Some("t_1"),
                Some("sg_1"),
                "completed",
                Some("Run tests"),
            )
            .expect("plaintext suggestion must publish");
        assert_eq!(key, "m%2F1:s%201");
        assert_eq!(
            val,
            json!({
                "machineId": "m/1",
                "sessionId": "s 1",
                "sourceTurnId": "t_1",
                "suggestionId": "sg_1",
                "result": { "type": "completed", "text": "Run tests" }
            })
        );
        assert_eq!(store.get(&key), Some(val));
        let over = "x".repeat(PROMPT_SUGGESTION_MAX_TEXT_LEN + 1);
        assert!(
            store
                .publish(false, "m_1", "s_2", None, None, "completed", Some(&over))
                .is_none()
        );
    }

    #[test]
    fn out_of_turn_unread_matches_only_message_chunk_and_advances_meta() {
        assert!(should_mark_session_unread(&AcpInboundEvent::MessageChunk {
            text: "hi".to_owned()
        }));
        assert!(!should_mark_session_unread(
            &AcpInboundEvent::ThoughtChunk {
                text: "hm".to_owned()
            }
        ));
        let dp_raw = Arc::new(MockDp::default());
        dp_raw
            .meta
            .lock()
            .insert("lastMessageAt".to_owned(), json!(2_000));
        let dp: Arc<dyn DataPlaneSyncPort> = dp_raw.clone();
        let ws = WorkspaceId("ws_1".to_owned());
        assert!(!maybe_mark_out_of_turn_unread(
            &dp, None, &ws, "s_1", false, false, 3_000
        ));
        assert!(!maybe_mark_out_of_turn_unread(
            &dp, None, &ws, "s_1", true, true, 3_000
        ));
        assert!(!maybe_mark_out_of_turn_unread(
            &dp, None, &ws, "s_1", true, false, 1_500
        ));
        assert_eq!(dp_raw.meta_writes.load(Ordering::SeqCst), 0);
        assert!(maybe_mark_out_of_turn_unread(
            &dp, None, &ws, "s_1", true, false, 3_000
        ));
        assert_eq!(dp_raw.meta_writes.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn chat_failed_notice_maps_structured_code_and_readable_text() {
        let auth = build_chat_failed_meta(
            "session_chat_failed",
            "auth_required (oauth): Please sign in again",
        );
        assert_eq!(auth["reason"], "acp_auth_required");
        assert_eq!(auth["message"], "Please sign in again");

        let git = build_chat_failed_meta(
            "session_chat_failed",
            "install_runtime: git executable not found in PATH",
        );
        assert_eq!(git["code"], "git_executable_not_found");
        assert_eq!(git["message"], "git executable not found in PATH");

        let agy = build_chat_failed_meta(
            "session_chat_failed",
            "Antigravity account verification required before continuing",
        );
        assert_eq!(agy["code"], "antigravity_verification_required");
    }

    #[test]
    fn turn_completed_plugin_event_matches_ts_frame_and_guards() {
        let meta = LoroMetaSessionInfo {
            session_id: "s_1".to_owned(),
            machine_id: "m_1".to_owned(),
            owner_user_id: Some("u_1".to_owned()),
            agent_config_id: None,
            cli_type: "claude".to_owned(),
            agent_type: "claude".to_owned(),
            project_kind: Some("local".to_owned()),
            local_project_id: Some("p_1".to_owned()),
            local_project_path: None,
            use_worktree: false,
            is_worktree: false,
            project_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
            acp_session_id: None,
            history_backend: None,
            message_queue_updated_at: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        };
        let frame = build_turn_completed_plugin_event(
            "ws_1",
            "m_1",
            "u_1",
            &meta,
            "s_1",
            "a_1",
            Some("t_1"),
            2_500,
            Some(1_000),
            "end_turn",
            Some("role_1"),
        )
        .expect("plugin event frame");
        assert_eq!(frame["type"], "event");
        assert_eq!(frame["eventType"], "session.turn.completed");
        assert_eq!(
            frame["eventId"],
            "[\"session.turn.completed\",\"s_1\",\"a_1\",2500]"
        );
        assert_eq!(frame["payload"]["durationMs"], 1_500);
        assert_eq!(frame["payload"]["agentRoleId"], "role_1");
        assert_eq!(frame["payload"]["userTurnId"], "t_1");
        assert_eq!(frame["payload"]["project"]["projectId"], "p_1");

        // Archived session never emits session.turn.completed.
        let archived = LoroMetaSessionInfo {
            is_archived: true,
            ..meta
        };
        assert!(
            build_turn_completed_plugin_event(
                "ws_1",
                "m_1",
                "u_1",
                &archived,
                "s_1",
                "a_1",
                Some("t_1"),
                2_500,
                Some(1_000),
                "end_turn",
                None,
            )
            .is_none()
        );
    }
}
