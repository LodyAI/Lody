use crate::DaemonRuntime;
use crate::mcp_session_read_helpers::{NormalizedSessionMeta, assistant_output_text};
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
    let trimmed_aid = assistant_id.map(str::trim).filter(|s| !s.is_empty());
    for entry in entries.iter().rev() {
        if entry.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let eid = non_empty_entry_id(entry);
        let entry_turn = entry
            .get("userTurnId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let turn_matches = entry_turn.is_some_and(|u| turn_ids.iter().any(|t| t == u));
        let turn_conflicts = entry_turn.is_some_and(|u| !turn_ids.iter().any(|t| t == u));
        let id_matches = !turn_conflicts && trimmed_aid.is_some_and(|aid| eid == Some(aid));
        if turn_matches || id_matches {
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

/// Matches TS `coordinator-workflow.ts:649-654` & `session-data/read.ts:130`:
/// assistant association strictly requires `entry.userTurnId == user_turn_id`.
/// Conflicting or missing `userTurnId` must never be claimed even if `id` happens to match.
fn matches_assistant_for_user_turn(entry: &Value, user_turn_id: &str) -> bool {
    entry.get("role").and_then(Value::as_str) == Some("assistant")
        && entry
            .get("userTurnId")
            .and_then(Value::as_str)
            .map(str::trim)
            == Some(user_turn_id)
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

/// TS `isTargetInputDurable` (`coordinator-workflow.ts:724-755`):
/// requires target metadata, a matching user turn row, and at least one durability signal.
fn is_target_input_durable(
    meta: Option<&NormalizedSessionMeta>,
    raw_meta: Option<&Map<String, Value>>,
    user_entry: Option<&Value>,
    user_turn_id: &str,
    entries: &[Value],
) -> bool {
    if meta.is_none() && raw_meta.is_none() {
        return false;
    }
    let Some(user) = user_entry else {
        return false;
    };
    let meta_matches = meta.is_some_and(|m| {
        m.latest_user_msg_id.as_deref() == Some(user_turn_id)
            || m.processing_user_msg_id.as_deref() == Some(user_turn_id)
    }) || raw_meta.is_some_and(|rm| {
        rm.get("latestUserMsgId").and_then(Value::as_str) == Some(user_turn_id)
            || rm.get("processingUserMsgId").and_then(Value::as_str) == Some(user_turn_id)
            || rm.get("lastHandledUserMsgId").and_then(Value::as_str) == Some(user_turn_id)
    });
    let user_status = entry_status(Some(user));
    let assistant_is_terminal = entries.iter().any(|e| {
        matches_assistant_for_user_turn(e, user_turn_id) && is_terminal_assistant_entry(e)
    });
    meta_matches
        || matches!(
            user_status,
            Some("handled" | "failed" | "canceled" | "cancelled")
        )
        || assistant_is_terminal
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TargetEvaluationOutcome {
    pub(super) promoted_input_durable: bool,
    pub(super) settlement: Option<TargetSettlementDecision>,
}

/// Evaluates whether an active operation item promotes `inputDurable` and/or settles.
///
/// Matches TS `coordinator-workflow.ts:562-618, 645-721`:
/// - Unconfirmed input (`!item.input_durable`) first checks `is_target_input_durable` (requiring
///   metadata + user row + durability evidence) and stays active when unconfirmed.
/// - `user.status === "handled" | "completed"` proves durability only, never turn completion.
/// - Non-standalone success requires a matching terminal assistant entry (`userTurnId == user_turn_id`,
///   `finished == true` or numeric `endedAt`) with a real non-empty `id` (`assistantTurnId`).
/// - Steer handoff (`:400-414`): if no successor assistant row exists yet, settled/failed/cancelled
///   steer leaves the prior terminal assistant standing rather than failing the original turn.
pub(super) fn evaluate_target_settlement(
    item: &OperationItemRecord,
    user_turn_id: &str,
    entries: &[Value],
    meta: Option<&NormalizedSessionMeta>,
    raw_meta: Option<&Map<String, Value>>,
    is_roost: bool,
    on_startup: bool,
) -> TargetEvaluationOutcome {
    let is_archived = raw_meta
        .and_then(|m| m.get("isArchived"))
        .and_then(Value::as_bool)
        == Some(true);
    let user_entry = find_user_entry(entries, user_turn_id);
    let user_status = entry_status(user_entry);
    let roost_unknown =
        has_roost_delivery_unknown(raw_meta, user_turn_id, user_status, is_roost, on_startup);

    let mut promoted_input_durable = false;
    if !item.input_durable {
        if is_target_input_durable(meta, raw_meta, user_entry, user_turn_id, entries) {
            promoted_input_durable = true;
        } else {
            if roost_unknown {
                return TargetEvaluationOutcome {
                    promoted_input_durable: false,
                    settlement: Some(failed_decision(Some(steer_unknown_error()))),
                };
            }
            return TargetEvaluationOutcome {
                promoted_input_durable: false,
                settlement: None,
            };
        }
    }

    if item.standalone {
        return TargetEvaluationOutcome {
            promoted_input_durable,
            settlement: Some(TargetSettlementDecision {
                status: OperationItemStatus::Succeeded,
                assistant_turn_id: None,
                output_text: None,
                error: None,
                standalone: true,
            }),
        };
    }

    if roost_unknown {
        return TargetEvaluationOutcome {
            promoted_input_durable,
            settlement: Some(failed_decision(Some(steer_unknown_error()))),
        };
    }

    match user_status {
        Some("failed") => {
            return TargetEvaluationOutcome {
                promoted_input_durable,
                settlement: Some(failed_decision(None)),
            };
        }
        Some("canceled" | "cancelled") => {
            return TargetEvaluationOutcome {
                promoted_input_durable,
                settlement: Some(cancelled_decision(
                    "TARGET_CANCELLED",
                    "Target turn was cancelled",
                )),
            };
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
        let settlement = match entry_status(latest_assistant) {
            Some("failed") => Some(failed_decision(None)),
            Some("canceled" | "cancelled") => Some(cancelled_decision(
                "TARGET_CANCELLED",
                "Target turn was cancelled",
            )),
            _ if effective_durable && is_archived => Some(cancelled_decision(
                "TARGET_ARCHIVED",
                "Target session was archived before turn finished",
            )),
            _ => None,
        };
        return TargetEvaluationOutcome {
            promoted_input_durable,
            settlement,
        };
    };

    for _ in 0..MAX_STEER_HANDOFF_HOPS {
        let Some(curr_id) = non_empty_entry_id(current) else {
            return TargetEvaluationOutcome {
                promoted_input_durable,
                settlement: None,
            };
        };
        let Some(successor_turn_id) = find_steer_successor(raw_meta, curr_id) else {
            break;
        };
        let succ_user = find_user_entry(entries, &successor_turn_id);
        let succ_user_status = entry_status(succ_user);
        let succ_latest = entries
            .iter()
            .rev()
            .find(|e| matches_assistant_for_user_turn(e, &successor_turn_id));

        // TS :400-409: if successor assistant entry is absent, only unsettled input keeps waiting;
        // otherwise an unstarted steer loses the race and `current` stands.
        if succ_latest.is_none() {
            let settling = succ_user.is_none()
                || matches!(
                    succ_user_status,
                    Some("processing" | "pending_apply" | "pending")
                );
            if settling {
                return TargetEvaluationOutcome {
                    promoted_input_durable,
                    settlement: None,
                };
            }
            break;
        }

        // Only evaluate successor terminal user status once a successor assistant entry exists (TS :410-413).
        if has_roost_delivery_unknown(
            raw_meta,
            &successor_turn_id,
            succ_user_status,
            is_roost,
            on_startup,
        ) {
            return TargetEvaluationOutcome {
                promoted_input_durable,
                settlement: Some(failed_decision(Some(steer_unknown_error()))),
            };
        }
        match succ_user_status {
            Some("failed") => {
                return TargetEvaluationOutcome {
                    promoted_input_durable,
                    settlement: Some(failed_decision(None)),
                };
            }
            Some("canceled" | "cancelled") => {
                return TargetEvaluationOutcome {
                    promoted_input_durable,
                    settlement: Some(cancelled_decision(
                        "TARGET_CANCELLED",
                        "Target turn was cancelled",
                    )),
                };
            }
            _ => {}
        }

        let succ_terminal = entries.iter().rev().find(|e| {
            matches_assistant_for_user_turn(e, &successor_turn_id) && is_terminal_assistant_entry(e)
        });
        let Some(next) = succ_terminal else {
            let settlement = match entry_status(succ_latest) {
                Some("failed") => Some(failed_decision(None)),
                Some("canceled" | "cancelled") => Some(cancelled_decision(
                    "TARGET_CANCELLED",
                    "Target turn was cancelled",
                )),
                _ => None,
            };
            return TargetEvaluationOutcome {
                promoted_input_durable,
                settlement,
            };
        };
        current = next;
    }

    match entry_status(Some(current)) {
        Some("failed") => {
            return TargetEvaluationOutcome {
                promoted_input_durable,
                settlement: Some(failed_decision(None)),
            };
        }
        Some("canceled" | "cancelled") => {
            return TargetEvaluationOutcome {
                promoted_input_durable,
                settlement: Some(cancelled_decision(
                    "TARGET_CANCELLED",
                    "Target turn was cancelled",
                )),
            };
        }
        _ => {}
    }

    let Some(final_aid) = non_empty_entry_id(current) else {
        return TargetEvaluationOutcome {
            promoted_input_durable,
            settlement: None,
        };
    };
    let preview = extract_raw_assistant_text(current)
        .map(|text| truncate_utf8_bytes(&text, MAX_OUTPUT_PREVIEW_BYTES));
    TargetEvaluationOutcome {
        promoted_input_durable,
        settlement: Some(TargetSettlementDecision {
            status: OperationItemStatus::Succeeded,
            assistant_turn_id: Some(final_aid.to_string()),
            output_text: preview,
            error: None,
            standalone: false,
        }),
    }
}

impl DaemonRuntime {
    pub(crate) fn reconcile_single_active_operation(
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

        let outcome = evaluate_target_settlement(
            item,
            user_turn_id,
            &entries,
            meta.as_ref(),
            raw_meta.as_ref(),
            is_roost,
            on_startup,
        );

        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let mut promoted_op = None;
        if outcome.promoted_input_durable && outcome.settlement.is_none() {
            promoted_op = self
                .deps
                .inbox
                .update_operation_item_target(
                    &op.requester_session_id,
                    &op.operation_id,
                    item.index,
                    Some(target_sid),
                    Some(user_turn_id),
                    true,
                    now_ms,
                )
                .ok()
                .flatten();
        }

        let Some(decision) = outcome.settlement else {
            return promoted_op;
        };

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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::{BTreeMap, BTreeSet};

    fn test_meta(id: &str) -> NormalizedSessionMeta {
        NormalizedSessionMeta {
            id: id.to_string(),
            title: None,
            created_at_ms: 0,
            last_activity_ms: 0,
            archived: false,
            owner_user_id: "user-1".to_string(),
            has_explicit_owner: true,
            machine_id: "m-1".to_string(),
            agent_config_id: None,
            agent_role_id: None,
            opened_by_session_id: None,
            opened_by_root_session_id: None,
            parent_session_id: None,
            parent_conversation_id: None,
            child_session_placement: None,
            settled_at_ms: None,
            execution_context: Value::Null,
            branch: None,
            pull_requests: Vec::new(),
            history_backend: Some("loro".to_string()),
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            steer_turn_statuses: BTreeMap::new(),
            missing_history_user_turns: BTreeSet::new(),
        }
    }

    fn test_item(input_durable: bool, standalone: bool) -> OperationItemRecord {
        OperationItemRecord {
            index: 0,
            key: "target-0".to_string(),
            status: OperationItemStatus::Accepted,
            target_session_id: Some("child-1".to_string()),
            user_turn_id: Some("turn-1".to_string()),
            assistant_turn_id: None,
            output_text: None,
            error: None,
            standalone,
            input_durable,
        }
    }

    #[test]
    fn raw_assistant_without_or_conflicting_user_turn_id_is_rejected() {
        let meta = test_meta("child-1");
        let item = test_item(true, false);

        let missing_user_turn_id = json!({
            "role": "assistant",
            "id": "assistant-turn-1",
            "status": "finished",
            "text": "should not match by id prefix",
        });
        let out_missing = evaluate_target_settlement(
            &item,
            "turn-1",
            &[missing_user_turn_id],
            Some(&meta),
            None,
            false,
            false,
        );
        assert!(out_missing.settlement.is_none());

        let conflicting_user_turn_id = json!({
            "role": "assistant",
            "id": "assistant-turn-1",
            "userTurnId": "turn-other",
            "status": "finished",
            "text": "should not match wrong turn",
        });
        let out_conflict = evaluate_target_settlement(
            &item,
            "turn-1",
            &[conflicting_user_turn_id],
            Some(&meta),
            None,
            false,
            false,
        );
        assert!(out_conflict.settlement.is_none());
    }

    #[test]
    fn non_durable_input_requires_meta_and_user_turn_before_settling() {
        let item = test_item(false, true);
        let handled_user = json!({
            "role": "user",
            "id": "turn-1",
            "status": "handled",
            "text": "hi",
        });

        let without_meta = evaluate_target_settlement(
            &item,
            "turn-1",
            std::slice::from_ref(&handled_user),
            None,
            None,
            false,
            false,
        );
        assert!(!without_meta.promoted_input_durable);
        assert!(without_meta.settlement.is_none());

        let meta = test_meta("child-1");
        let with_meta = evaluate_target_settlement(
            &item,
            "turn-1",
            &[handled_user],
            Some(&meta),
            None,
            false,
            false,
        );
        assert!(with_meta.promoted_input_durable);
        let settled = with_meta.settlement.expect("standalone durable settles");
        assert_eq!(settled.status, OperationItemStatus::Succeeded);
        assert!(settled.standalone);
    }
}
