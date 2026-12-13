use crate::DaemonRuntime;
use crate::mcp_session_read_helpers::assistant_output_text;
use lody_ports::{
    DataPlaneSyncPort, OperationItemError, OperationItemRecord, OperationItemStatus,
    OperationState, StoredOperationRecord, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Map, Value};
use std::sync::Arc;

pub(super) const MAX_OUTPUT_PREVIEW_BYTES: usize = 48 * 1024;
const MAX_STEER_HANDOFF_HOPS: usize = 16;

pub(super) fn truncate_utf8_bytes(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_string()
}

pub(super) fn extract_raw_assistant_text(entry: &Value) -> Option<String> {
    if let Some(text) = assistant_output_text(entry) {
        return Some(text);
    }
    match entry.get("text") {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Array(arr)) => {
            let parts: Vec<&str> = arr
                .iter()
                .filter_map(|item| item.get("text").and_then(Value::as_str))
                .filter(|s| !s.is_empty())
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join(""))
            }
        }
        _ => None,
    }
}

pub(super) fn find_assistant_preview_in_entries(
    entries: &[Value],
    assistant_id: Option<&str>,
    turn_ids: &[String],
) -> (Option<String>, Option<String>) {
    for entry in entries.iter().rev() {
        if entry.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let eid = non_empty_entry_id(entry);
        let id_matches = assistant_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some_and(|aid| eid == Some(aid))
            || entry
                .get("userTurnId")
                .and_then(Value::as_str)
                .is_some_and(|u| turn_ids.iter().any(|t| t == u));
        if id_matches {
            let preview = extract_raw_assistant_text(entry)
                .map(|text| truncate_utf8_bytes(&text, MAX_OUTPUT_PREVIEW_BYTES));
            return (eid.map(ToOwned::to_owned), preview);
        }
    }
    (None, None)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TargetSettlementDecision {
    pub(super) status: OperationItemStatus,
    pub(super) assistant_turn_id: Option<String>,
    pub(super) output_text: Option<String>,
    pub(super) error: Option<OperationItemError>,
    pub(super) standalone: bool,
}

fn non_empty_entry_id(entry: &Value) -> Option<&str> {
    entry
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn entry_status(entry: Option<&Value>) -> Option<&str> {
    entry.and_then(|e| e.get("status").and_then(Value::as_str))
}

fn find_user_entry<'a>(entries: &'a [Value], user_turn_id: &str) -> Option<&'a Value> {
    entries.iter().rev().find(|e| {
        e.get("role").and_then(Value::as_str) == Some("user")
            && e.get("id").and_then(Value::as_str) == Some(user_turn_id)
    })
}

fn matches_assistant_for_user_turn(entry: &Value, user_turn_id: &str) -> bool {
    if entry.get("role").and_then(Value::as_str) != Some("assistant") {
        return false;
    }
    let expected_aid = format!("assistant-{user_turn_id}");
    entry.get("userTurnId").and_then(Value::as_str) == Some(user_turn_id)
        || non_empty_entry_id(entry) == Some(expected_aid.as_str())
}

/// TS `isTerminalAssistantEntry`: an assistant entry is only complete when
/// `finished === true` or `endedAt` is a finite number.
fn is_terminal_assistant_entry(entry: &Value) -> bool {
    entry.get("role").and_then(Value::as_str) == Some("assistant")
        && (entry.get("finished").and_then(Value::as_bool) == Some(true)
            || entry.get("endedAt").is_some_and(Value::is_number))
}

fn find_steer_successor(
    raw_meta: Option<&Map<String, Value>>,
    assistant_turn_id: &str,
) -> Option<String> {
    let ledger = raw_meta
        .and_then(|m| m.get("steerOperationLedger"))
        .and_then(Value::as_object)?;
    ledger.values().find_map(|record| {
        let obj = record.as_object()?;
        if obj.get("expectedTurnId").and_then(Value::as_str) == Some(assistant_turn_id)
            && obj.get("delivery").and_then(Value::as_str) == Some("applied")
        {
            obj.get("userTurnId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        } else {
            None
        }
    })
}

fn failed_decision(error: Option<OperationItemError>) -> TargetSettlementDecision {
    TargetSettlementDecision {
        status: OperationItemStatus::Failed,
        assistant_turn_id: None,
        output_text: None,
        error: Some(error.unwrap_or_else(|| OperationItemError {
            code: "TARGET_FAILED".to_string(),
            message: "Target turn failed".to_string(),
            retryable: true,
        })),
        standalone: false,
    }
}

fn cancelled_decision(code: &str, message: &str) -> TargetSettlementDecision {
    TargetSettlementDecision {
        status: OperationItemStatus::Cancelled,
        assistant_turn_id: None,
        output_text: None,
        error: Some(OperationItemError {
            code: code.to_string(),
            message: message.to_string(),
            retryable: false,
        }),
        standalone: false,
    }
}

fn steer_unknown_error() -> OperationItemError {
    OperationItemError {
        code: "STEER_DELIVERY_UNKNOWN".to_string(),
        message: "Steer delivery outcome is unknown; refusing automatic replay".to_string(),
        retryable: false,
    }
}

fn has_roost_delivery_unknown(
    raw_meta: Option<&Map<String, Value>>,
    user_turn_id: &str,
    user_status: Option<&str>,
    is_roost: bool,
    on_startup: bool,
) -> bool {
    if user_status == Some("delivery_unknown") {
        return true;
    }
    if !is_roost {
        return false;
    }
    let meta_unknown = raw_meta
        .and_then(|m| m.get("steerTurnStatuses"))
        .and_then(|s| s.get(user_turn_id))
        .and_then(Value::as_str)
        == Some("delivery_unknown");
    let op_key = format!("steer:{user_turn_id}");
    let ledger_entry = raw_meta
        .and_then(|m| m.get("steerOperationLedger"))
        .and_then(|l| l.get(&op_key));
    let ledger_settled_unknown = ledger_entry.is_some_and(|e| {
        e.get("phase").and_then(Value::as_str) == Some("settled")
            && e.get("delivery").and_then(Value::as_str) == Some("unknown")
    });
    ledger_settled_unknown || (on_startup && meta_unknown)
}

/// Evaluates whether an active operation item should settle from target history and metadata.
///
/// Matches TS `coordinator-workflow.ts:619-721`:
/// - `user.status === "handled" | "completed"` alone proves only input durability, NOT completion.
/// - Non-standalone success requires a matching terminal assistant entry (`finished == true` or
///   numeric `endedAt`) with a real non-empty `id` (`assistantTurnId`); empty output text is valid.
pub(super) fn evaluate_target_settlement(
    item: &OperationItemRecord,
    user_turn_id: &str,
    entries: &[Value],
    raw_meta: Option<&Map<String, Value>>,
    is_roost: bool,
    on_startup: bool,
) -> Option<TargetSettlementDecision> {
    let is_archived = raw_meta
        .and_then(|m| m.get("isArchived"))
        .and_then(Value::as_bool)
        == Some(true);

    if item.standalone {
        if item.input_durable {
            return Some(TargetSettlementDecision {
                status: OperationItemStatus::Succeeded,
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: true,
            });
        }
        return None;
    }

    let user_entry = find_user_entry(entries, user_turn_id);
    let user_status = entry_status(user_entry);
    if has_roost_delivery_unknown(raw_meta, user_turn_id, user_status, is_roost, on_startup) {
        return Some(failed_decision(Some(steer_unknown_error())));
    }

    match user_status {
        Some("failed") => return Some(failed_decision(None)),
        Some("canceled" | "cancelled") => {
            return Some(cancelled_decision(
                "TARGET_CANCELLED",
                "Target turn was cancelled",
            ));
        }
        _ => {}
    }

    let latest_assistant = entries
        .iter()
        .rev()
        .find(|e| matches_assistant_for_user_turn(e, user_turn_id));
    let terminal_assistant = entries.iter().rev().find(|e| {
        matches_assistant_for_user_turn(e, user_turn_id) && is_terminal_assistant_entry(e)
    });

    let Some(mut current) = terminal_assistant else {
        match entry_status(latest_assistant) {
            Some("failed") => return Some(failed_decision(None)),
            Some("canceled" | "cancelled") => {
                return Some(cancelled_decision(
                    "TARGET_CANCELLED",
                    "Target turn was cancelled",
                ));
            }
            _ if item.input_durable && is_archived => {
                return Some(cancelled_decision(
                    "TARGET_ARCHIVED",
                    "Target session was archived before turn finished",
                ));
            }
            _ => return None,
        }
    };

    for _ in 0..MAX_STEER_HANDOFF_HOPS {
        let Some(curr_id) = non_empty_entry_id(current) else {
            return None;
        };
        let Some(successor_turn_id) = find_steer_successor(raw_meta, curr_id) else {
            break;
        };
        let succ_user = find_user_entry(entries, &successor_turn_id);
        let succ_user_status = entry_status(succ_user);
        if has_roost_delivery_unknown(
            raw_meta,
            &successor_turn_id,
            succ_user_status,
            is_roost,
            on_startup,
        ) {
            return Some(failed_decision(Some(steer_unknown_error())));
        }
        match succ_user_status {
            Some("failed") => return Some(failed_decision(None)),
            Some("canceled" | "cancelled") => {
                return Some(cancelled_decision(
                    "TARGET_CANCELLED",
                    "Target turn was cancelled",
                ));
            }
            _ => {}
        }

        let succ_latest = entries
            .iter()
            .rev()
            .find(|e| matches_assistant_for_user_turn(e, &successor_turn_id));
        let Some(_) = succ_latest else {
            let settling = succ_user.is_none()
                || matches!(
                    succ_user_status,
                    Some("processing" | "pending_apply" | "pending")
                );
            if settling {
                return None;
            }
            break;
        };

        let succ_terminal = entries.iter().rev().find(|e| {
            matches_assistant_for_user_turn(e, &successor_turn_id) && is_terminal_assistant_entry(e)
        });
        let Some(next) = succ_terminal else {
            match entry_status(succ_latest) {
                Some("failed") => return Some(failed_decision(None)),
                Some("canceled" | "cancelled") => {
                    return Some(cancelled_decision(
                        "TARGET_CANCELLED",
                        "Target turn was cancelled",
                    ));
                }
                _ => return None,
            }
        };
        current = next;
    }

    match entry_status(Some(current)) {
        Some("failed") => return Some(failed_decision(None)),
        Some("canceled" | "cancelled") => {
            return Some(cancelled_decision(
                "TARGET_CANCELLED",
                "Target turn was cancelled",
            ));
        }
        _ => {}
    }

    let final_aid = non_empty_entry_id(current)?.to_string();
    let preview = extract_raw_assistant_text(current)
        .map(|text| truncate_utf8_bytes(&text, MAX_OUTPUT_PREVIEW_BYTES));
    Some(TargetSettlementDecision {
        status: OperationItemStatus::Succeeded,
        assistant_turn_id: Some(final_aid),
        output_text: preview,
        error: None,
        standalone: false,
    })
}

impl DaemonRuntime {
    pub(super) fn reconcile_single_active_operation(
        &self,
        data_plane: &Arc<dyn DataPlaneSyncPort>,
        op: &StoredOperationRecord,
        on_startup: bool,
    ) -> Option<StoredOperationRecord> {
        if op.state != OperationState::Active {
            return None;
        }
        let item = op.items.first()?;
        let target_sid = item.target_session_id.as_deref()?;
        let user_turn_id = item.user_turn_id.as_deref()?;
        let ws = WorkspaceId(op.workspace_id.clone());

        let meta = data_plane
            .read_session_meta_entry(&ws, target_sid)
            .ok()
            .flatten();
        let raw_meta = data_plane
            .read_session_meta_fields_map(&ws, target_sid)
            .ok()
            .flatten();
        let is_roost = meta.as_ref().and_then(|m| m.history_backend.as_deref()) == Some("roost");
        let entries = if is_roost {
            data_plane
                .roost_read_raw_entries(&ws, target_sid)
                .unwrap_or_default()
        } else {
            data_plane
                .read_loro_session_history_entries(&ws, target_sid)
                .unwrap_or_default()
        };

        let decision = evaluate_target_settlement(
            item,
            user_turn_id,
            &entries,
            raw_meta.as_ref(),
            is_roost,
            on_startup,
        )?;

        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let settled_out = match self.deps.inbox.settle_operation_direct(
            &op.requester_session_id,
            &op.operation_id,
            decision.status,
            Some(target_sid),
            Some(user_turn_id),
            decision.assistant_turn_id.as_deref(),
            decision.output_text.as_deref(),
            decision.error.as_ref(),
            decision.standalone,
            false,
            now_ms,
        ) {
            Ok(updated) => updated,
            Err(err) => {
                Err::<(), _>(err).log_warn_if_err("mcp_orchestration.reconcile_settle");
                None
            }
        };
        if settled_out
            .as_ref()
            .is_some_and(|o| o.state == OperationState::Finished)
        {
            self.release_delegated_operation_watch(&op.requester_session_id, &op.operation_id);
            if !decision.standalone
                && let Some(runner) = &self.loro_runner
            {
                runner.schedule_session_drain(ws, op.requester_session_id.clone());
            }
        }
        settled_out
    }
}
