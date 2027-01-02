//! Conversation-visible parity helpers matching TS `apps/cli/src/lib/message-handler.ts`:
//! - Goal updates and clears in history (`:1989-2045`, `history-actions.ts:223-263`)
//! - Out-of-turn visible output unread marker (`:6736-6754`, `:7370-7389`)
//! - Structured `code` and readable message for `chat_failed` (`:2151-2187`, `ai.ts:1621`)
//! - `session.turn.completed` plugin event (`:7876-7908`, `session-turn-events.ts:63-98`)

use crate::plugin_worker::PluginWorkerSupervisor;
use lody_ports::{
    AcpInboundEvent, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, LoroMetaSessionInfo,
    LoroSessionDocMutation, WorkspaceId,
};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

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

/// Matches TS `shouldMarkSessionUnread` (`message-handler.ts:6736-6754`):
/// only `agent_message_chunk` marks an idle session unread.
pub(crate) fn should_mark_session_unread(ev: &AcpInboundEvent) -> bool {
    matches!(ev, AcpInboundEvent::MessageChunk { .. })
}

pub(crate) const OUT_OF_TURN_UNREAD_INTERVAL_MS: u64 = 5_000;

/// Rate-limits out-of-turn `lastMessageAt` writes so repo meta is updated once on the
/// first chunk, at most once every 5 s while chunks continue, and once when the stream stops.
#[derive(Default)]
pub(crate) struct OutOfTurnUnreadBatcher {
    last_written_ms: Option<u64>,
    pending_ms: Option<u64>,
}

impl OutOfTurnUnreadBatcher {
    pub(crate) fn on_chunk(&mut self, now_ms: u64) -> Option<u64> {
        let should_write = self
            .last_written_ms
            .is_none_or(|last| now_ms.saturating_sub(last) >= OUT_OF_TURN_UNREAD_INTERVAL_MS);
        if should_write {
            self.last_written_ms = Some(now_ms);
            self.pending_ms = None;
            Some(now_ms)
        } else {
            self.pending_ms = Some(now_ms);
            None
        }
    }

    pub(crate) fn flush_due(&mut self, now_ms: u64) -> Option<u64> {
        let pending = self.pending_ms?;
        let due = self
            .last_written_ms
            .is_none_or(|last| now_ms.saturating_sub(last) >= OUT_OF_TURN_UNREAD_INTERVAL_MS);
        if due {
            self.pending_ms = None;
            self.last_written_ms = Some(pending);
            Some(pending)
        } else {
            None
        }
    }

    pub(crate) fn flush_final(&mut self) -> Option<u64> {
        let pending = self.pending_ms.take()?;
        if self.last_written_ms.is_some_and(|last| last >= pending) {
            return None;
        }
        self.last_written_ms = Some(pending);
        Some(pending)
    }
}

/// Updates `lastMessageAt` on an idle session for out-of-turn visible output,
/// writing only when `now_ms` strictly advances the stored value.
pub(crate) fn maybe_mark_out_of_turn_unread(
    dp: &Arc<dyn DataPlaneSyncPort>,
    push_sink: Option<&Arc<dyn DataPlanePushSink>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_idle: bool,
    now_ms: u64,
) -> bool {
    if !is_idle {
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
    pub(crate) reset_at: Option<String>,
    pub(crate) reset_at_epoch_seconds: Option<u64>,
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
/// optional quota `resetAt` / `resetAtEpochSeconds`, and a readable message without raw
/// internal prefixes (`auth_required (...): `, etc.).
pub(crate) fn classify_chat_failed_notice(
    reason: &str,
    message: &str,
    failure: Option<&lody_ports::AcpFailure>,
    reference_ms: i64,
) -> ClassifiedChatFailure {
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

    let mapped_reason = if crate::turn_robustness::is_billing_exhausted(message, failure) {
        "acp_billing_exhausted"
    } else if crate::turn_robustness::is_quota_exhausted(message, failure) {
        "acp_quota_exhausted"
    } else if lower.contains("auth_required")
        || lower.contains("authentication required")
        || lower.contains("not authenticated")
        || lower.contains("please sign in")
        || code == Some("antigravity_verification_required")
    {
        "acp_auth_required"
    } else if lower.contains("overloaded")
        || crate::turn_robustness::is_structured_provider_overloaded(failure)
    {
        "acp_provider_overloaded"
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

    let (reset_at, reset_at_epoch_seconds) = if matches!(
        mapped_reason,
        "acp_quota_exhausted" | "acp_provider_overloaded"
    ) {
        match crate::turn_robustness::extract_failure_reset_at(message, failure, reference_ms) {
            Some((iso, epoch)) => (Some(iso), epoch),
            None => (None, None),
        }
    } else {
        (None, None)
    };

    ClassifiedChatFailure {
        reason: mapped_reason.to_owned(),
        code,
        message: strip_internal_failure_prefix(message),
        reset_at,
        reset_at_epoch_seconds,
    }
}

/// Builds the `items[0].meta` object stored for a `chat_failed` system notice.
pub(crate) fn build_chat_failed_meta(
    reason: &str,
    message: &str,
    failure: Option<&lody_ports::AcpFailure>,
    reference_ms: i64,
) -> Value {
    let classified = classify_chat_failed_notice(reason, message, failure, reference_ms);
    let mut obj = Map::new();
    obj.insert("reason".to_owned(), json!(classified.reason));
    if let Some(code) = classified.code {
        obj.insert("code".to_owned(), json!(code));
    }
    obj.insert("message".to_owned(), json!(classified.message));
    if let Some(reset_at) = classified.reset_at {
        obj.insert("resetAt".to_owned(), json!(reset_at));
    }
    if let Some(sec) = classified.reset_at_epoch_seconds {
        obj.insert("resetAtEpochSeconds".to_owned(), json!(sec));
    }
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

/// Emits `session.turn.completed` through the unified `publish_session_event` worker path.
#[allow(clippy::too_many_arguments)]
pub(crate) fn emit_turn_completed_plugin_event(
    worker: &PluginWorkerSupervisor,
    ctx: &crate::plugin_worker::PluginLaunchContext,
    workspace_id: &WorkspaceId,
    local_machine_id: &str,
    local_user_id: &str,
    encrypted_root: Option<&std::path::Path>,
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
        &workspace_id.0,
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
    ) && let Err(err) = worker.publish_session_event(
        ctx,
        workspace_id,
        local_machine_id,
        local_user_id,
        encrypted_root,
        frame,
    ) {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            session_id = %session_id,
            turn_id = %turn_id,
            error = %err,
            "failed to publish session.turn.completed plugin event"
        );
    }
}

/// Emits `session.turn.completed` from a `LoroTurnSettlement` when the plugin worker is
/// alive or a plugin `catalog.json` is installed for the workspace, and the finished
/// assistant entry exists in history with a numeric `endedAt`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn maybe_emit_turn_completed_from_settlement(
    worker: &PluginWorkerSupervisor,
    ctx: &crate::plugin_worker::PluginLaunchContext,
    dp: &Arc<dyn DataPlaneSyncPort>,
    e2ee_gateway: Option<&Arc<crate::e2ee_gateway::E2eeRemoteRpcGateway>>,
    encrypted_root_resolver: &Arc<
        parking_lot::RwLock<Option<Arc<dyn crate::plugin_worker::EncryptedPluginRootResolver>>>,
    >,
    local_machine_id: &str,
    daemon_account_id: Option<&str>,
    settlement: &crate::loro_session_runner::LoroTurnSettlement,
) {
    let Some((is_encrypted, encrypted_root)) =
        crate::plugin_session_events::resolve_session_event_security(
            e2ee_gateway,
            encrypted_root_resolver,
            &settlement.workspace_id,
        )
    else {
        return;
    };
    if !worker.can_deliver_session_event(ctx, &settlement.workspace_id, encrypted_root.as_deref()) {
        return;
    }
    let Ok(Some(fields)) =
        dp.read_session_meta_fields_map(&settlement.workspace_id, &settlement.session_id)
    else {
        return;
    };
    let meta_owner = fields.get("userId").and_then(Value::as_str);
    let resolved_data_dir =
        crate::plugin_worker::resolve_worker_host_env(ctx.project_catalog_data_dir.as_deref())
            .ok()
            .map(|h| h.data_dir);
    let Some(daemon_user) = crate::plugin_session_events::resolve_session_event_owner(
        &settlement.workspace_id,
        local_machine_id,
        meta_owner,
        daemon_account_id,
        resolved_data_dir.as_deref(),
    ) else {
        return;
    };
    let parent_session_id = fields
        .get("parentSessionId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    if is_encrypted && parent_session_id.is_some() {
        return;
    }
    let is_roost = fields.get("historyBackend").and_then(Value::as_str) == Some("roost");
    let matches_completed = |e: &Value| {
        e.get("id").and_then(Value::as_str) == Some(settlement.assistant_id.as_str())
            && e.get("role").and_then(Value::as_str) == Some("assistant")
            && e.get("finished").and_then(Value::as_bool) == Some(true)
    };
    let assistant_entry = if is_roost {
        match dp.roost_read_raw_entry(
            &settlement.workspace_id,
            &settlement.session_id,
            &settlement.assistant_id,
        ) {
            Ok(Some(entry)) if matches_completed(&entry) => entry,
            Ok(None) => return,
            Ok(Some(_)) => {
                let Ok(entries) =
                    dp.read_history_entries(&settlement.workspace_id, &settlement.session_id, true)
                else {
                    return;
                };
                let Some(entry) = entries.into_iter().rev().find(matches_completed) else {
                    return;
                };
                entry
            }
            Err(_) => return,
        }
    } else {
        let Ok(entries) =
            dp.read_history_entries(&settlement.workspace_id, &settlement.session_id, false)
        else {
            return;
        };
        let Some(entry) = entries.into_iter().rev().find(matches_completed) else {
            return;
        };
        entry
    };
    let assistant_entry = &assistant_entry;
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
        owner_user_id: Some(daemon_user.clone()),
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
        project_new_branch: None,
        base_branch: None,
        branch_name: None,
        parent_session_id,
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
        ctx,
        &settlement.workspace_id,
        local_machine_id,
        &daemon_user,
        encrypted_root.as_deref(),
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

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DataPlaneDelta, DataPlaneSyncResult, PortResult};
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct MockDp {
        meta: Mutex<BTreeMap<String, Value>>,
        meta_reads: AtomicUsize,
        meta_writes: AtomicUsize,
        history_reads: AtomicUsize,
        mutations: Mutex<Vec<LoroSessionDocMutation>>,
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
            self.meta_reads.fetch_add(1, Ordering::SeqCst);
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
            self.history_reads.fetch_add(1, Ordering::SeqCst);
            Ok(Vec::new())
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
            &dp, None, &ws, "s_1", false, 3_000
        ));
        assert!(!maybe_mark_out_of_turn_unread(
            &dp, None, &ws, "s_1", true, 1_500
        ));
        assert_eq!(dp_raw.meta_writes.load(Ordering::SeqCst), 0);
        assert!(maybe_mark_out_of_turn_unread(
            &dp, None, &ws, "s_1", true, 3_000
        ));
        assert_eq!(dp_raw.meta_writes.load(Ordering::SeqCst), 1);

        // Rate-limiter writes once on the first chunk, at most once per 5 s during a burst,
        // and once when the stream stops.
        let mut batcher = OutOfTurnUnreadBatcher::default();
        let mut writes = 0usize;
        for ts in [10_000, 10_045, 10_090, 11_000, 14_999] {
            if let Some(ms) = batcher.on_chunk(ts) {
                assert!(maybe_mark_out_of_turn_unread(
                    &dp, None, &ws, "s_1", true, ms
                ));
                writes += 1;
            }
            if let Some(ms) = batcher.flush_due(ts) {
                assert!(maybe_mark_out_of_turn_unread(
                    &dp, None, &ws, "s_1", true, ms
                ));
                writes += 1;
            }
        }
        assert_eq!(writes, 1, "burst under 5 s writes only on the first chunk");
        assert_eq!(batcher.flush_due(14_999), None);
        if let Some(ms) = batcher.on_chunk(15_000) {
            assert!(maybe_mark_out_of_turn_unread(
                &dp, None, &ws, "s_1", true, ms
            ));
            writes += 1;
        }
        assert_eq!(writes, 2, "chunk at +5 s writes once");
        assert_eq!(batcher.on_chunk(15_500), None);
        if let Some(ms) = batcher.flush_final() {
            assert!(maybe_mark_out_of_turn_unread(
                &dp, None, &ws, "s_1", true, ms
            ));
            writes += 1;
        }
        assert_eq!(writes, 3, "stop flush writes final trailing timestamp once");
        assert_eq!(batcher.flush_final(), None);
        assert_eq!(dp_raw.meta_writes.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn chat_failed_notice_maps_structured_code_and_readable_text() {
        let ref_ms = 1_700_000_000_000_i64;
        let auth = build_chat_failed_meta(
            "session_chat_failed",
            "auth_required (oauth): Please sign in again",
            None,
            ref_ms,
        );
        assert_eq!(auth["reason"], "acp_auth_required");
        assert_eq!(auth["message"], "Please sign in again");

        let git = build_chat_failed_meta(
            "session_chat_failed",
            "install_runtime: git executable not found in PATH",
            None,
            ref_ms,
        );
        assert_eq!(git["code"], "git_executable_not_found");
        assert_eq!(git["message"], "git executable not found in PATH");

        let agy = build_chat_failed_meta(
            "session_chat_failed",
            "Antigravity account verification required before continuing",
            None,
            ref_ms,
        );
        assert_eq!(agy["code"], "antigravity_verification_required");
    }

    #[test]
    fn turn_completed_skips_history_reads_when_plugin_worker_is_not_alive() {
        let dir = tempfile::tempdir().expect("tempdir");
        let worker = PluginWorkerSupervisor::default();
        let ctx = crate::plugin_worker::PluginLaunchContext {
            project_catalog_data_dir: Some(dir.path().to_path_buf()),
            artifact_source: lody_ports::ManagedArtifactSource::Disabled,
            data_plane_slot: Arc::new(parking_lot::RwLock::new(None)),
            data_plane: None,
        };
        let dp_raw = Arc::new(MockDp::default());
        let dp: Arc<dyn DataPlaneSyncPort> = dp_raw.clone();
        let enc_roots = Arc::new(parking_lot::RwLock::new(None));
        let settlement = crate::loro_session_runner::LoroTurnSettlement::failed(
            &WorkspaceId("ws_1".to_owned()),
            "s_1",
            vec!["t_1".to_owned()],
            "a_1",
            "boom",
        );
        maybe_emit_turn_completed_from_settlement(
            &worker,
            &ctx,
            &dp,
            None,
            &enc_roots,
            "m_1",
            Some("u_1"),
            &settlement,
        );
        assert_eq!(dp_raw.meta_reads.load(Ordering::SeqCst), 0);
        assert_eq!(dp_raw.history_reads.load(Ordering::SeqCst), 0);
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
            project_new_branch: None,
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
