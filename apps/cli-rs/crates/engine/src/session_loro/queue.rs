use super::admission::Admission;
use super::{
    append_json_streaming_text, commit_session_doc_delta, load_session_doc, loro_to_json,
    read_session_meta_fields, roost_append_raw_entry_locked, roost_find_queued_turn_status,
    update_loro_session_meta_fields, write::append_loro_history_entry,
};
use crate::hub::LoroEngineHub;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use lody_telemetry::ResultObserveExt as _;
use loro::{ContainerTrait, LoroList, LoroMap, LoroMovableList, LoroValue, ValueOrContainer};
use loro_repo_engine::RoomKey;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

/// Matches TS `EDITING_LEASE_MS` (`apps/cli/src/lib/loro/doc.ts`).
pub(super) const EDITING_LEASE_MS: u64 = 5 * 60 * 1000;
/// Matches TS bounded `queuePromotionLedger` (`apps/cli/src/lib/loro/doc.ts`).
const QUEUE_PROMOTION_LEDGER_LIMIT: usize = 64;

fn map_loro_err<E: std::fmt::Display>(err: E) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

fn non_empty_trimmed_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn parse_u64_json(val: &Value) -> Option<u64> {
    val.as_u64()
        .or_else(|| val.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64))
}

struct MqEntry {
    index: usize,
    cid: Option<String>,
    map: Option<LoroMap>,
    value: Value,
}

#[derive(Default)]
struct QueuedHistoryState {
    user_exists: bool,
    user_status: Option<String>,
    assistant_ended: bool,
}

impl QueuedHistoryState {
    fn is_settled_or_processing(&self) -> bool {
        self.assistant_ended
            || matches!(
                self.user_status.as_deref(),
                Some("handled" | "failed" | "canceled" | "processing")
            )
    }
}

fn peek_ready_mq_entry(
    doc: &loro::LoroDoc,
    meta: &Value,
    mq: &LoroMovableList,
    now_ms: Option<u64>,
) -> Option<MqEntry> {
    for idx in 0..mq.len() {
        let (cid, map, value) = match mq.get(idx) {
            Some(ValueOrContainer::Container(c)) => {
                let cid = Some(c.id().to_string());
                if let Ok(map) = c.into_map() {
                    let value = loro_to_json(&map.get_deep_value());
                    (cid, Some(map), value)
                } else {
                    (cid, None, Value::Null)
                }
            }
            Some(ValueOrContainer::Value(v)) => {
                let value = loro_to_json(&v);
                let cid = non_empty_trimmed_str(value.get("$cid")).map(ToOwned::to_owned);
                (cid, None, value)
            }
            None => continue,
        };
        if value.get("paused").and_then(Value::as_bool) == Some(true)
            || non_empty_trimmed_str(value.get("userTurnId")).is_some_and(|id| {
                super::input_queue::reserved(doc, id) || super::admission::owned_marker(meta, id)
            })
        {
            continue;
        }
        // Preserve queue order and editing lease at the head of the ready queue.
        if value.get("isEditing").and_then(Value::as_bool) == Some(true) {
            let started_at = value.get("editingStartedAt").and_then(parse_u64_json);
            let lease_expired = match (now_ms, started_at) {
                (Some(now), Some(started)) if now > 0 => {
                    now.saturating_sub(started) >= EDITING_LEASE_MS
                }
                _ => false,
            };
            if !lease_expired {
                return None;
            }
        }
        return Some(MqEntry {
            index: idx,
            cid,
            map,
            value,
        });
    }
    None
}

fn map_str(map: &LoroMap, key: &str) -> Option<String> {
    match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) => Some(s.to_string()),
        _ => None,
    }
}

fn map_is_number(map: &LoroMap, key: &str) -> bool {
    matches!(
        map.get(key),
        Some(ValueOrContainer::Value(
            LoroValue::I64(_) | LoroValue::Double(_)
        ))
    )
}

fn map_is_true(map: &LoroMap, key: &str) -> bool {
    matches!(
        map.get(key),
        Some(ValueOrContainer::Value(LoroValue::Bool(true)))
    )
}

fn find_loro_queued_turn_state(history: &LoroList, queued_turn_id: &str) -> QueuedHistoryState {
    for idx in (0..history.len()).rev() {
        match history.get(idx) {
            Some(ValueOrContainer::Container(c)) => {
                let Ok(map) = c.into_map() else {
                    continue;
                };
                let role = map_str(&map, "role");
                if role.as_deref() == Some("user")
                    && map_str(&map, "id").as_deref() == Some(queued_turn_id)
                {
                    return QueuedHistoryState {
                        user_exists: true,
                        user_status: map_str(&map, "status"),
                        assistant_ended: false,
                    };
                }
                if role.as_deref() == Some("assistant")
                    && map_str(&map, "userTurnId").as_deref() == Some(queued_turn_id)
                    && (map_is_number(&map, "endedAt") || map_is_true(&map, "finished"))
                {
                    return QueuedHistoryState {
                        user_exists: false,
                        user_status: None,
                        assistant_ended: true,
                    };
                }
            }
            Some(ValueOrContainer::Value(LoroValue::Map(m))) => {
                let role = match m.get("role") {
                    Some(LoroValue::String(s)) => Some(s.as_str()),
                    _ => None,
                };
                if role == Some("user")
                    && matches!(m.get("id"), Some(LoroValue::String(s)) if s.as_str() == queued_turn_id)
                {
                    let user_status = match m.get("status") {
                        Some(LoroValue::String(s)) => Some(s.to_string()),
                        _ => None,
                    };
                    return QueuedHistoryState {
                        user_exists: true,
                        user_status,
                        assistant_ended: false,
                    };
                }
                if role == Some("assistant")
                    && matches!(m.get("userTurnId"), Some(LoroValue::String(s)) if s.as_str() == queued_turn_id)
                    && (matches!(
                        m.get("endedAt"),
                        Some(LoroValue::I64(_) | LoroValue::Double(_))
                    ) || matches!(m.get("finished"), Some(LoroValue::Bool(true))))
                {
                    return QueuedHistoryState {
                        user_exists: false,
                        user_status: None,
                        assistant_ended: true,
                    };
                }
            }
            _ => {}
        }
    }
    QueuedHistoryState::default()
}

fn find_roost_queued_turn_state(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    queued_turn_id: &str,
) -> PortResult<QueuedHistoryState> {
    let (user_exists, user_status, assistant_ended) =
        roost_find_queued_turn_status(hub, workspace_id, session_id, queued_turn_id)?;
    Ok(QueuedHistoryState {
        user_exists,
        user_status,
        assistant_ended,
    })
}

fn find_queued_turn_history_state(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    history: &LoroList,
    queued_turn_id: &str,
) -> PortResult<QueuedHistoryState> {
    if is_roost {
        find_roost_queued_turn_state(hub, workspace_id, session_id, queued_turn_id)
    } else {
        Ok(find_loro_queued_turn_state(history, queued_turn_id))
    }
}

fn build_queued_user_entry<'a>(
    item: &'a Value,
    turn_id: &str,
    timestamp: &str,
) -> (Value, Option<&'a str>) {
    let task = item.get("task").and_then(Value::as_str).unwrap_or("");
    let user_id = item.get("userId").and_then(Value::as_str).unwrap_or("");
    let mut entry = json!({
        "id":turn_id, "role":"user", "status":"pending", "finished":true,
        "read":false, "timestamp":timestamp, "fileDiff":[],
    });
    if !user_id.is_empty() {
        entry["userId"] = json!(user_id);
    }
    if let Some(author) = item.get("author").filter(|v| v.is_object()) {
        entry["author"] = author.clone();
    }
    if let Some(cfg) = item.get("acpSessionConfig").filter(|v| !v.is_null()) {
        entry["inputConfig"] = cfg.clone();
    }
    if let Some(intent) = item.get("e2eeIntent").and_then(Value::as_str) {
        entry["e2eeIntent"] = json!(intent);
        if let Some(derived) = item.get("derivedFrom").filter(|v| v.is_object()) {
            entry["derivedFrom"] = derived.clone();
        }
    }
    if let Some(items) = queued_turn_items_with_attachments(task, item.get("acpSessionConfig")) {
        entry["items"] = Value::Array(items);
        (entry, None)
    } else {
        append_json_streaming_text(&mut entry, "text", task);
        (entry, Some(task))
    }
}

pub(super) fn queued_turn_items_with_attachments(
    task: &str,
    acp_session_config: Option<&Value>,
) -> Option<Vec<Value>> {
    let blocks = acp_session_config?.get("inputBlocks")?.as_array()?;
    let attachments: Vec<Value> = blocks
        .iter()
        .filter(|b| {
            matches!(
                b.get("type").and_then(Value::as_str),
                Some("image" | "file" | "local_attachment")
            )
        })
        .cloned()
        .collect();
    if attachments.is_empty() {
        return None;
    }
    let mut items = Vec::with_capacity(attachments.len() + 1);
    if !task.trim().is_empty() {
        items.push(json!({ "type": "text", "text": task }));
    }
    items.extend(attachments);
    Some(items)
}

/// Match queueSourceFingerprint in session-backend.ts across daemon upgrades.
/// Identity, the frozen input and pause state are durable. Container ids,
/// display names and leases are not part of the content.
fn queue_source_fingerprint(item: &Value) -> PortResult<String> {
    let mut body = json!({ "paused":item["paused"] == true });
    for key in [
        "task",
        "userId",
        "timestamp",
        "acpSessionConfig",
        "userTurnId",
        "operationId",
        "author",
        "project",
        "derivedFrom",
        "e2eeIntent",
    ] {
        if let Some(field) = item.get(key) {
            body[key] = field.clone();
        }
    }
    let mut canonical = String::new();
    crate::schedules::write_canonical_json(&body, &mut canonical).map_err(|error| {
        PortError::from_source(
            PortErrorKind::InvalidInput,
            "Invalid stored queue input",
            error,
        )
    })?;
    Ok(hex::encode(Sha256::digest(canonical.as_bytes())))
}

#[allow(clippy::too_many_arguments)]
fn update_queue_promotion_meta(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    meta_val: &mut Value,
    operation_id: &str,
    queue_cid: &str,
    queued_turn_id: &str,
    source_fingerprint: &str,
    state: &str,
    now_ms: Option<u64>,
    publish_latest: bool,
) -> PortResult<()> {
    let Some(meta_obj) = meta_val.as_object_mut() else {
        return Ok(());
    };
    let mut ledger = meta_obj
        .get("queuePromotionLedger")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    ledger.insert(
        operation_id.to_string(),
        json!({
            "queueCid": queue_cid,
            "userTurnId": queued_turn_id,
            "sourceFingerprint": source_fingerprint,
            "state": state,
            "updatedAt": now_ms.unwrap_or(0),
        }),
    );
    if ledger.len() > QUEUE_PROMOTION_LEDGER_LIMIT {
        let mut entries: Vec<(String, Value)> = ledger.into_iter().collect();
        entries.sort_by_key(|(k, v)| {
            (
                k == operation_id,
                v.get("updatedAt").and_then(parse_u64_json).unwrap_or(0),
            )
        });
        let keep_from = entries.len().saturating_sub(QUEUE_PROMOTION_LEDGER_LIMIT);
        ledger = entries.into_iter().skip(keep_from).collect();
    }
    let ledger_val = Value::Object(ledger);
    meta_obj.insert("queuePromotionLedger".to_string(), ledger_val.clone());

    let mut fields = BTreeMap::new();
    fields.insert("queuePromotionLedger".to_string(), ledger_val);
    if publish_latest {
        let latest = json!(queued_turn_id);
        meta_obj.insert("latestUserMsgId".to_string(), latest.clone());
        fields.insert("latestUserMsgId".to_string(), latest);
    }
    update_loro_session_meta_fields(hub, workspace_id, session_id, &fields)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn promote_first_queued_message(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    new_turn_id: &str,
    timestamp: &str,
    now_ms: Option<u64>,
    expected_user_turn_id: Option<&str>,
) -> PortResult<Option<String>> {
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    let key = RoomKey::doc(format!("session-{session_id}"));
    if !super::needs_full_read(hub, workspace_id, &key, super::DrainList::Queue)? {
        return Ok(None);
    }
    let (room, doc) = load_session_doc(hub, workspace_id, session_id)?;
    let before_vv = doc.oplog_vv();
    let mq = doc.get_movable_list("mq");
    if mq.is_empty() {
        return Ok(None);
    }

    let history = doc.get_list("history");
    let cancel_request = doc
        .get_by_str_path("cancelRequest")
        .map(|v| loro_to_json(&v.get_deep_value()));
    let cancel_turn_id = cancel_request
        .as_ref()
        .and_then(|c| non_empty_trimmed_str(c.get("turnId")))
        .map(ToOwned::to_owned);
    let cancel_pause_inbox = cancel_request
        .as_ref()
        .and_then(|c| c.get("pauseInbox").and_then(Value::as_bool))
        .unwrap_or(true);

    let mut meta_val =
        Value::Object(read_session_meta_fields(hub, workspace_id, session_id)?.unwrap_or_default());
    if expected_user_turn_id.is_none() {
        let doc_meta_paused = loro_to_json(&doc.get_map("meta").get_deep_value())
            .get("queuePaused")
            .and_then(Value::as_bool);
        let queue_paused = doc_meta_paused
            .unwrap_or_else(|| meta_val.get("queuePaused").and_then(Value::as_bool) == Some(true));
        if queue_paused {
            return Ok(None);
        }
    }
    let mut doc_mutated = false;
    let mut returned_id = None;
    let mut last_paused_index: Option<usize> = None;

    while let Some(head) = peek_ready_mq_entry(&doc, &meta_val, &mq, now_ms) {
        if last_paused_index == Some(head.index) {
            break;
        }
        let raw_user_turn_id = non_empty_trimmed_str(head.value.get("userTurnId"));
        // Retiring a stale head must not transfer its offer to the next draft.
        // Stop also respects isEditing even if ordinary promotion would expire the lease.
        if let Some(expected) = expected_user_turn_id
            && (raw_user_turn_id != Some(expected) || head.value["isEditing"] == true)
        {
            break;
        }
        let queued_turn_id = raw_user_turn_id
            .map(ToOwned::to_owned)
            .or_else(|| head.cid.as_deref().map(|c| format!("queued-{c}")))
            .unwrap_or_else(|| new_turn_id.to_string());
        // A delayed legacy writer can recreate mq, but cannot execute a copy
        // under an ID reserved by a versioned decision (even after retirement).
        if super::input_queue::reserved(&doc, &queued_turn_id)
            || super::admission::owned_marker(&meta_val, &queued_turn_id)
        {
            break;
        }
        let queue_cid = head.cid.clone().unwrap_or_else(|| queued_turn_id.clone());
        let operation_id = non_empty_trimmed_str(head.value.get("operationId"))
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| {
                let op_suffix = raw_user_turn_id
                    .or(head.cid.as_deref())
                    .unwrap_or(queued_turn_id.as_str());
                format!("queue:{op_suffix}")
            });

        let meta = &mut meta_val;

        // A resumed or already consumed promotion authorizes only the input
        // prepared by that daemon. Never retire a newer edit under the same id.
        let fingerprint = queue_source_fingerprint(&head.value)?;
        let prior = &meta["queuePromotionLedger"][&operation_id];
        if prior
            .get("sourceFingerprint")
            .is_some_and(|digest| digest != &fingerprint)
            || prior
                .get("userTurnId")
                .is_some_and(|id| id != &queued_turn_id)
        {
            break;
        }
        let checkpoint = |meta: &mut Value, state: &str, publish_latest: bool| {
            update_queue_promotion_meta(
                hub,
                workspace_id,
                session_id,
                meta,
                &operation_id,
                &queue_cid,
                &queued_turn_id,
                &fingerprint,
                state,
                now_ms,
                publish_latest,
            )
        };

        enum GateOutcome {
            Hold,
            PauseCancel,
            ConsumeStale,
            InspectHistory {
                steer_pending: bool,
                ledger_state: Option<String>,
                pending_activation: Option<String>,
                processing_matches: bool,
                latest_matches: bool,
            },
        }

        let gate_outcome = {
            let admission = Admission::new(meta, &workspace_id.0);
            if admission.is_queue_item_fenced(
                head.cid.as_deref(),
                raw_user_turn_id,
                &queued_turn_id,
            ) {
                GateOutcome::Hold
            } else {
                let ledger_state = meta["queuePromotionLedger"][&operation_id]["state"]
                    .as_str()
                    .map(ToOwned::to_owned);
                let steer_status = meta["steerTurnStatuses"][&queued_turn_id].as_str();
                if ledger_state.as_deref() == Some("queue_consumed")
                    || admission.is_queued_turn_settled_by_meta(&queued_turn_id)
                {
                    GateOutcome::ConsumeStale
                } else if cancel_turn_id.as_deref() == Some(queued_turn_id.as_str()) {
                    if cancel_pause_inbox {
                        GateOutcome::PauseCancel
                    } else {
                        GateOutcome::ConsumeStale
                    }
                } else if meta["lastCanceledTurn"]
                    .as_str()
                    .filter(|m| !m.starts_with("cancel-request:"))
                    == Some(queued_turn_id.as_str())
                {
                    GateOutcome::PauseCancel
                } else {
                    GateOutcome::InspectHistory {
                        steer_pending: steer_status == Some("pending"),
                        ledger_state,
                        pending_activation: admission.pending_activation().map(ToOwned::to_owned),
                        processing_matches: meta["processingUserMsgId"].as_str()
                            == Some(queued_turn_id.as_str()),
                        latest_matches: meta["latestUserMsgId"].as_str()
                            == Some(queued_turn_id.as_str()),
                    }
                }
            }
        };

        match gate_outcome {
            GateOutcome::Hold => break,
            GateOutcome::PauseCancel => {
                if let Some(map) = head.map {
                    map.insert("paused", true).map_err(map_loro_err)?;
                    last_paused_index = Some(head.index);
                } else {
                    mq.delete(head.index, 1).map_err(map_loro_err)?;
                }
                doc_mutated = true;
                continue;
            }
            GateOutcome::ConsumeStale => {
                mq.delete(head.index, 1).map_err(map_loro_err)?;
                doc_mutated = true;
                checkpoint(meta, "queue_consumed", false)
                    .log_warn_if_err("engine.queue_consumed_receipt");
                continue;
            }
            GateOutcome::InspectHistory {
                steer_pending,
                ledger_state,
                pending_activation,
                processing_matches,
                latest_matches,
            } => {
                let history_state = find_queued_turn_history_state(
                    hub,
                    workspace_id,
                    session_id,
                    is_roost,
                    &history,
                    &queued_turn_id,
                )?;
                if history_state.is_settled_or_processing() {
                    mq.delete(head.index, 1).map_err(map_loro_err)?;
                    doc_mutated = true;
                    checkpoint(meta, "queue_consumed", false)
                        .log_warn_if_err("engine.queue_consumed_receipt");
                    continue;
                }
                if steer_pending {
                    // A refused steer still owes an ordinary run through its own history row.
                    break;
                }

                if !history_state.user_exists
                    && matches!(
                        ledger_state.as_deref(),
                        Some("history_accepted" | "activation_published")
                    )
                {
                    // The ledger can sync ahead of the history room.
                    break;
                }

                if history_state.user_exists {
                    if pending_activation
                        .as_deref()
                        .is_some_and(|pending| pending != queued_turn_id)
                    {
                        // Never overwrite another pending turn's metadata activation pointer.
                        break;
                    }
                    if processing_matches
                        || (ledger_state.as_deref() == Some("activation_published")
                            && latest_matches)
                    {
                        mq.delete(head.index, 1).map_err(map_loro_err)?;
                        doc_mutated = true;
                        checkpoint(meta, "queue_consumed", false)
                            .log_warn_if_err("engine.queue_consumed_receipt");
                        continue;
                    }
                    // History committed before activation or queue removal completed; repair
                    // activation and retire the queue row without overwriting history.
                    checkpoint(meta, "activation_published", true)?;
                    mq.delete(head.index, 1).map_err(map_loro_err)?;
                    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
                    checkpoint(meta, "queue_consumed", false)
                        .log_warn_if_err("engine.queue_consumed_receipt");
                    returned_id = Some(queued_turn_id);
                    break;
                }

                checkpoint(meta, "prepared", false)?;
                let (entry, stream) =
                    build_queued_user_entry(&head.value, &queued_turn_id, timestamp);
                if is_roost {
                    roost_append_raw_entry_locked(
                        hub,
                        workspace_id,
                        session_id,
                        &entry,
                        &_doc_guard,
                    )?;
                } else {
                    append_loro_history_entry(&history, &entry, stream)?;
                    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
                }
                // Both backends keep the source until publication succeeds.
                // A retry after a failed activation repairs the existing history.
                let before_removal = if is_roost {
                    before_vv.clone()
                } else {
                    doc.oplog_vv()
                };
                checkpoint(meta, "activation_published", true)?;
                mq.delete(head.index, 1).map_err(map_loro_err)?;
                commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_removal)?;
                checkpoint(meta, "queue_consumed", false)
                    .log_warn_if_err("engine.queue_consumed_receipt");
                returned_id = Some(queued_turn_id);
                break;
            }
        }
    }

    if doc_mutated && returned_id.is_none() {
        commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
    }
    Ok(returned_id)
}

#[cfg(test)]
mod tests {
    use super::super::{
        json_to_loro_value, mutate_loro_session_doc, read_loro_session_history_entries,
        roost_append_raw_entry, roost_read_raw_entries, write_session_meta_entry,
    };
    use super::*;
    use lody_ports::{LoroSessionDocMutation, MachineId};

    fn read_history(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        is_roost: bool,
    ) -> Vec<Value> {
        if is_roost {
            roost_read_raw_entries(hub, ws, sid).expect("read roost history")
        } else {
            read_loro_session_history_entries(hub, ws, sid).expect("read loro history")
        }
    }

    fn read_mq(hub: &LoroEngineHub, ws: &WorkspaceId, sid: &str) -> Vec<(String, Value)> {
        let (_, doc) = load_session_doc(hub, ws, sid).expect("load session doc");
        let mq = doc.get_movable_list("mq");
        (0..mq.len())
            .filter_map(|idx| match mq.get(idx) {
                Some(ValueOrContainer::Container(c)) => {
                    let cid = c.id().to_string();
                    let map = c.into_map().ok()?;
                    Some((cid, loro_to_json(&map.get_deep_value())))
                }
                _ => None,
            })
            .collect()
    }

    fn push_mq_item(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        fields: &[(&str, Value)],
    ) -> String {
        let (room, doc) = load_session_doc(hub, ws, sid).expect("load session doc");
        let before_vv = doc.oplog_vv();
        let mq = doc.get_movable_list("mq");
        let item = mq.push_container(LoroMap::new()).expect("push mq item");
        for (k, v) in fields {
            item.insert(k, json_to_loro_value(v)).expect("set mq field");
        }
        let cid = item.id().to_string();
        commit_session_doc_delta(hub, ws, &room, &doc, &before_vv).expect("commit mq item");
        cid
    }

    fn promote(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        is_roost: bool,
        fallback_id: &str,
        ts: &str,
        now_ms: Option<u64>,
    ) -> Option<String> {
        mutate_loro_session_doc(
            hub,
            ws,
            sid,
            is_roost,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: fallback_id.to_string(),
                timestamp: ts.to_string(),
                now_ms,
                expected_user_turn_id: None,
            },
            None,
        )
        .expect("promote queued message")
    }

    fn promote_after_stop(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sid: &str,
        is_roost: bool,
        expected: &str,
        now_ms: u64,
    ) -> Option<String> {
        mutate_loro_session_doc(
            hub,
            ws,
            sid,
            is_roost,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: "fallback".into(),
                timestamp: "T1".into(),
                now_ms: Some(now_ms),
                expected_user_turn_id: Some(expected.into()),
            },
            None,
        )
        .unwrap()
    }

    #[test]
    fn local_queue_keeps_the_stored_identity_and_never_revives_a_withdrawn_draft() {
        use lody_ports::{
            DataPlaneSyncPort as _,
            data_plane::{LocalQueueOp as Op, LocalQueueState as State},
        };
        let hub = LoroEngineHub::in_memory(MachineId("m".into()));
        let ws = WorkspaceId("lw_local".into());
        let sid = "session";
        write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).unwrap();
        let run = |id: &str, op: Op<'_>| hub.local_roost_queue_op(&ws, sid, "local:u", id, op);
        let room = RoomKey::doc(format!("session-{sid}"));
        assert_eq!(
            run("one", Op::Lookup { expected: None }).unwrap(),
            State::Missing
        );
        assert_eq!(
            hub.local_roost_queue_page(&ws, sid, "local:u", None)
                .unwrap()["items"],
            json!([])
        );
        assert!(hub.read_doc_replica(&ws, &room).unwrap().is_none());
        let add = |id: &str, task: &str| {
            run(
                id,
                Op::Enqueue {
                    first: false,
                    item: &json!({
                        "userTurnId":id,"userId":"local:u","task":task,"acpSessionConfig":{"prompt":task}
                    }),
                },
            )
        };
        assert_eq!(add("one", "stored").unwrap(), State::Changed);
        assert!(
            run(
                "one",
                Op::Lookup {
                    expected: Some(&json!({
                        "prompt":"stored","cliType":"custom","modelId":"another-model"
                    }))
                }
            )
            .is_err()
        );
        assert_eq!(add("one", "stored").unwrap(), State::Queued);
        assert!(add("one", "replacement").is_err());
        assert_eq!(add("two", "second").unwrap(), State::Changed);
        let rows = read_mq(&hub, &ws, sid);
        assert_eq!(rows.len(), 2);
        let (cid, other) = (&rows[0].0, &rows[1].0);
        assert_eq!(
            run("one", Op::Withdraw { cid: other }).unwrap(),
            State::Missing
        );
        assert!(
            hub.local_roost_queue_op(&ws, sid, "another", "one", Op::Withdraw { cid })
                .is_err()
        );
        assert_eq!(run("one", Op::Withdraw { cid }).unwrap(), State::Changed);
        assert_eq!(add("one", "stored").unwrap(), State::Receipt);
        assert_eq!(read_mq(&hub, &ws, sid).len(), 1);
        assert_eq!(
            promote(&hub, &ws, sid, true, "fallback", "T", Some(20)).as_deref(),
            Some("two")
        );
        assert_eq!(
            run("two", Op::Withdraw { cid: other }).unwrap(),
            State::Missing
        );
        assert_eq!(add("two", "second").unwrap(), State::Receipt);
        let history = read_history(&hub, &ws, sid, true);
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["id"], "two");
        assert_eq!(history[0]["inputConfig"]["prompt"], "second");
        assert!(read_mq(&hub, &ws, sid).is_empty());
    }

    #[test]
    fn local_queue_pages_preserve_order_and_resume_only_the_selected_stopped_draft() {
        use lody_ports::{
            DataPlaneSyncPort as _,
            data_plane::{LocalQueueOp as Op, LocalQueueState as State},
        };
        let hub = LoroEngineHub::in_memory(MachineId("m".into()));
        let ws = WorkspaceId("lw_local".into());
        let sid = "session";
        write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).unwrap();
        let (room, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let before = doc.oplog_vv();
        let mq = doc.get_movable_list("mq");
        for i in 0..20 {
            let row = mq.push_container(LoroMap::new()).unwrap();
            row.insert("userTurnId", format!("u-{i}")).unwrap();
            row.insert("userId", if i == 18 { "other" } else { "local:u" })
                .unwrap();
            row.insert("task", "文".repeat(120)).unwrap();
            row.insert("isEditing", i == 19).unwrap();
            row.insert("paused", i == 18).unwrap();
        }
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
        let page = |after| hub.local_roost_queue_page(&ws, sid, "local:u", after);
        let first = page(None).unwrap();
        assert_eq!(first["items"].as_array().unwrap().len(), 16);
        assert_eq!(first["items"][0]["text"], "文".repeat(85));
        assert_eq!(first["items"][0]["truncated"], true);
        let second = page(first["next"].as_str()).unwrap();
        assert_eq!(second["items"].as_array().unwrap().len(), 3);
        assert_eq!(second["items"][0]["inputId"], "u-16");
        assert_eq!(second["items"][2]["editing"], true);
        assert!(second["next"].is_null());
        let run = |id: &str, op: Op<'_>| {
            hub.local_roost_queue_op(&ws, sid, "local:u", id, op)
                .unwrap()
        };
        let cid = second["items"][0]["queueItemId"].as_str().unwrap();
        let editing = second["items"][2]["queueItemId"].as_str().unwrap();
        assert_eq!(run("u-19", Op::Withdraw { cid: editing }), State::Missing);
        assert_eq!(
            run(
                "u-16",
                Op::Move {
                    cid,
                    before: first["items"][0]["queueItemId"].as_str()
                }
            ),
            State::Changed
        );
        assert_eq!(page(None).unwrap()["items"][0]["queueItemId"], cid);
        assert_eq!(run("active", Op::PauseAfterStop), State::Changed);
        assert_eq!(promote(&hub, &ws, sid, true, "none", "T", Some(20)), None);
        let send = Op::Send {
            cid,
            timestamp: "T",
            resumed_id: Some("resumed"),
        };
        assert_eq!(run("u-16", send), State::Changed);
        assert_eq!(run("u-16", send), State::Missing);
        assert_eq!(
            promote(&hub, &ws, sid, true, "none", "T", Some(20)).as_deref(),
            Some("resumed")
        );
        assert_eq!(promote(&hub, &ws, sid, true, "none", "T", Some(20)), None);
        assert_eq!(read_mq(&hub, &ws, sid).len(), 19);
    }

    #[test]
    fn interrupt_only_arms_for_the_exact_ready_input_and_unchanged_control() {
        use lody_ports::DataPlaneSyncPort as _;
        let hub = LoroEngineHub::in_memory(MachineId("machine".into()));
        let ws = WorkspaceId("workspace".into());
        let sid = "session";
        write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).unwrap();
        for (turn, paused, editing) in [
            ("first", false, false),
            ("draft", true, false),
            ("editing", false, true),
        ] {
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("message")),
                    ("userTurnId", json!(turn)),
                    ("paused", json!(paused)),
                    ("isEditing", json!(editing)),
                ],
            );
        }
        let arm = |id, request| {
            hub.interrupt_queued_turn(&ws, sid, id, "assistant-old", None, request)
                .unwrap()
        };
        for id in ["missing", "draft", "editing"] {
            assert!(!arm(id, "stale"));
        }
        assert!(arm("first", "current"));
        assert!(!arm("first", "stale"));
        let ctrl = hub.read_loro_session_control(&ws, sid).unwrap();
        assert_eq!(ctrl.cancel_request_id.as_deref(), Some("current"));
        assert_eq!(ctrl.cancel_pause_inbox, Some(false));
        assert_eq!(ctrl.queued_count, 1);
    }

    #[test]
    fn uses_trimmed_user_turn_id_or_stable_container_cid_across_loro_and_roost() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_cid".to_string()));
            let ws = WorkspaceId("ws_cid".to_string());
            let sid = "s_cid";
            write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).expect("init meta");

            let cid1 = push_mq_item(
                &hub,
                &ws,
                sid,
                &[("task", json!("first")), ("userTurnId", json!("  "))],
            );
            let cid2 = push_mq_item(&hub, &ws, sid, &[("task", json!("second"))]);
            let _cid3 = push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("third")),
                    ("userTurnId", json!("  explicit-3  ")),
                ],
            );

            let p1 = promote(&hub, &ws, sid, is_roost, "fallback-1", "T1", Some(1_000));
            let p2 = promote(&hub, &ws, sid, is_roost, "fallback-2", "T2", Some(1_000));
            let p3 = promote(&hub, &ws, sid, is_roost, "fallback-3", "T3", Some(1_000));
            let p4 = promote(&hub, &ws, sid, is_roost, "fallback-4", "T4", Some(1_000));

            let expected1 = format!("queued-{cid1}");
            let expected2 = format!("queued-{cid2}");
            assert_eq!(p1.as_deref(), Some(expected1.as_str()));
            assert_eq!(p2.as_deref(), Some(expected2.as_str()));
            assert_eq!(p3.as_deref(), Some("explicit-3"));
            assert_eq!(p4, None);
            assert_ne!(expected1, expected2);
            assert!(read_mq(&hub, &ws, sid).is_empty());

            let history = read_history(&hub, &ws, sid, is_roost);
            assert_eq!(history.len(), 3);
            assert_eq!(history[0]["id"], expected1);
            assert_eq!(history[1]["id"], expected2);
            assert_eq!(history[2]["id"], "explicit-3");

            let meta = read_session_meta_fields(&hub, &ws, sid)
                .expect("read meta")
                .expect("meta exists");
            assert_eq!(meta.get("latestUserMsgId"), Some(&json!("explicit-3")));
            assert_eq!(
                meta.get("queuePromotionLedger")
                    .and_then(|l| l.get(format!("queue:{cid1}")))
                    .and_then(|r| r.get("state")),
                Some(&json!("queue_consumed"))
            );
            assert_eq!(
                meta.get("queuePromotionLedger")
                    .and_then(|l| l.get("queue:explicit-3"))
                    .and_then(|r| r.get("state")),
                Some(&json!("queue_consumed"))
            );
        }
    }

    #[test]
    fn import_fence_holds_same_workspace_queue_items_but_allows_other_workspace() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_fence".to_string()));
            let ws_here = WorkspaceId("ws_here".to_string());
            let sid = "s_fence";

            let cid_q = push_mq_item(&hub, &ws_here, sid, &[("task", json!("fenced by cid"))]);
            let _cid_t = push_mq_item(
                &hub,
                &ws_here,
                sid,
                &[
                    ("task", json!("fenced by turnId")),
                    ("userTurnId", json!("turn-fenced")),
                ],
            );
            write_session_meta_entry(
                &hub,
                &ws_here,
                sid,
                true,
                &BTreeMap::from([(
                    "importFence".to_string(),
                    json!({
                        "workspaceId": ws_here.0,
                        "queueItemIds": [cid_q],
                        "turnIds": ["turn-fenced"],
                    }),
                )]),
            )
            .expect("write meta");

            assert_eq!(
                promote(&hub, &ws_here, sid, is_roost, "fb", "T1", Some(1_000)),
                None
            );
            assert_eq!(read_mq(&hub, &ws_here, sid).len(), 2);
            assert!(read_history(&hub, &ws_here, sid, is_roost).is_empty());

            // Importing the same fence into a different workspace must not hold queue items there.
            let ws_other = WorkspaceId("ws_other".to_string());
            let cid_other = push_mq_item(&hub, &ws_other, sid, &[("task", json!("other ws"))]);
            write_session_meta_entry(
                &hub,
                &ws_other,
                sid,
                true,
                &BTreeMap::from([(
                    "importFence".to_string(),
                    json!({
                        "workspaceId": ws_here.0,
                        "queueItemIds": [cid_other],
                        "turnIds": ["other-turn"],
                    }),
                )]),
            )
            .expect("write other meta");

            let expected = format!("queued-{cid_other}");
            assert_eq!(
                promote(&hub, &ws_other, sid, is_roost, "fb", "T2", Some(1_000)),
                Some(expected)
            );
        }
    }

    #[test]
    fn paused_and_editing_retain_drafts_and_honor_order_and_lease() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_hold".to_string()));
            let ws = WorkspaceId("ws_hold".to_string());
            let sid = "s_hold";
            write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).expect("init meta");

            // Paused item at index 0 is skipped and retained, while item 1 promotes.
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("paused draft")),
                    ("userTurnId", json!("paused-1")),
                    ("paused", json!(true)),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("active editing")),
                    ("userTurnId", json!("edit-1")),
                    ("isEditing", json!(true)),
                    ("editingStartedAt", json!(10_000)),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("behind editing")),
                    ("userTurnId", json!("after-edit")),
                ],
            );

            // Editing head blocks queue order even though "after-edit" is ready.
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T1", Some(20_000)),
                None
            );
            assert_eq!(read_mq(&hub, &ws, sid).len(), 3);
            assert!(read_history(&hub, &ws, sid, is_roost).is_empty());

            // Stop cannot use an expired lease to run an editing draft.
            assert_eq!(
                promote_after_stop(
                    &hub,
                    &ws,
                    sid,
                    is_roost,
                    "edit-1",
                    10_000 + EDITING_LEASE_MS
                ),
                None
            );
            // Once editing lease (>= 5m) expires, edit-1 promotes, then after-edit promotes;
            // paused-1 stays retained in mq.
            assert_eq!(
                promote(
                    &hub,
                    &ws,
                    sid,
                    is_roost,
                    "fb",
                    "T2",
                    Some(10_000 + EDITING_LEASE_MS)
                ),
                Some("edit-1".to_string())
            );
            assert_eq!(
                promote(
                    &hub,
                    &ws,
                    sid,
                    is_roost,
                    "fb",
                    "T3",
                    Some(10_000 + EDITING_LEASE_MS + 1)
                ),
                Some("after-edit".to_string())
            );
            assert_eq!(
                promote(
                    &hub,
                    &ws,
                    sid,
                    is_roost,
                    "fb",
                    "T4",
                    Some(10_000 + EDITING_LEASE_MS + 2)
                ),
                None
            );
            let remaining = read_mq(&hub, &ws, sid);
            assert_eq!(remaining.len(), 1);
            assert_eq!(remaining[0].1["userTurnId"], "paused-1");
            assert_eq!(remaining[0].1["paused"], true);
        }
    }

    #[test]
    fn a_typescript_checkpoint_cannot_consume_a_subsequent_edit_on_takeover() {
        // Captured from the synthetic real-Loro fixture in session-backend.test.ts.
        let original = "77010f51a7271e9739b1e9249757dfe46cd699b103bf8283233befe80bf682ba";
        for roost in [true, false] {
            for (stage, task) in [
                ("activation_published", "new text"),
                ("prepared", "new text"),
                ("queue_consumed", "new text"),
                ("activation_published", "hello"),
                ("prepared", "hello"),
            ] {
                let hub = LoroEngineHub::in_memory(MachineId("m".into()));
                let ws = WorkspaceId("w".into());
                let sid = "takeover";
                let cid = push_mq_item(
                    &hub,
                    &ws,
                    sid,
                    &[
                        ("task", json!(task)),
                        ("userId", json!("user-1")),
                        ("userTurnId", json!("turn-1")),
                        ("operationId", json!("queue:turn-1")),
                        ("timestamp", json!("2026-09-30T00:00:00.000Z")),
                        ("acpSessionConfig", json!({})),
                    ],
                );
                let record = json!({
                    "queueCid":cid, "userTurnId":"turn-1", "state":stage,
                    "sourceFingerprint":original,"updatedAt":100,
                });
                write_session_meta_entry(
                    &hub,
                    &ws,
                    sid,
                    true,
                    &BTreeMap::from([(
                        "queuePromotionLedger".into(),
                        json!({"queue:turn-1":record}),
                    )]),
                )
                .unwrap();
                // A late edit reached mq after v1's history was accepted.
                let already_landed = stage != "prepared" && task != "hello";
                if already_landed {
                    let source = json!({"userId":"user-1", "task":"hello","acpSessionConfig":{}});
                    if roost {
                        roost_append_raw_entry(
                            &hub,
                            &ws,
                            sid,
                            &build_queued_user_entry(&source, "turn-1", "T0").0,
                        )
                        .unwrap();
                    } else {
                        let (room, doc) = load_session_doc(&hub, &ws, sid).unwrap();
                        let before = doc.oplog_vv();
                        let (entry, stream) = build_queued_user_entry(&source, "turn-1", "T0");
                        append_loro_history_entry(&doc.get_list("history"), &entry, stream)
                            .unwrap();
                        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
                    }
                    update_loro_session_meta_fields(
                        &hub,
                        &ws,
                        sid,
                        &BTreeMap::from([("latestUserMsgId".into(), json!("turn-1"))]),
                    )
                    .unwrap();
                }
                let result = promote(&hub, &ws, sid, roost, "fallback", "T1", Some(200));
                let meta = read_session_meta_fields(&hub, &ws, sid).unwrap().unwrap();
                let after = &meta["queuePromotionLedger"]["queue:turn-1"];
                let history = read_history(&hub, &ws, sid, roost);
                let queue = read_mq(&hub, &ws, sid);
                if task == "hello" && stage == "prepared" {
                    assert_eq!(result.as_deref(), Some("turn-1"));
                    assert!(queue.is_empty());
                    assert_eq!(history.len(), 1);
                    assert_eq!(after["state"], "queue_consumed");
                    assert_eq!(after["sourceFingerprint"], original);
                } else {
                    assert!(result.is_none(), "{stage}: executed the changed input");
                    assert_eq!(queue.len(), 1, "{stage}: dropped the changed input");
                    assert_eq!(queue[0].1["task"], task);
                    assert_eq!(history.len(), usize::from(already_landed));
                    if already_landed {
                        assert_eq!(history[0]["items"][0]["text"], "hello");
                    }
                    assert_eq!(after, &record);
                    assert_eq!(meta.contains_key("latestUserMsgId"), already_landed);
                }
            }
        }
    }

    #[test]
    fn settled_canceled_consumed_and_steer_entries_never_replay() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_settled".to_string()));
            let ws = WorkspaceId("ws_settled".to_string());
            let sid = "s_settled";

            // Seed terminal history entries for handled, canceled, and assistant-ended turns.
            let handled_entry = json!({
                "id": "hist-handled", "role": "user", "status": "handled", "timestamp": "T0"
            });
            let asst_ended_entry = json!({
                "id": "asst-done", "role": "assistant", "userTurnId": "asst-ended", "endedAt": 500
            });
            if is_roost {
                roost_append_raw_entry(&hub, &ws, sid, &handled_entry).expect("roost handled");
                roost_append_raw_entry(&hub, &ws, sid, &asst_ended_entry).expect("roost asst");
            } else {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load");
                let before = doc.oplog_vv();
                let history = doc.get_list("history");
                for entry in [&handled_entry, &asst_ended_entry] {
                    let m = history.push_container(LoroMap::new()).expect("push");
                    for (k, v) in entry.as_object().expect("obj") {
                        m.insert(k.as_str(), json_to_loro_value(v)).expect("ins");
                    }
                }
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }

            let cid_consumed = push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("resurrected consumed")),
                    ("userTurnId", json!("consumed-1")),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("meta handled")),
                    ("userTurnId", json!("meta-handled")),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("meta canceled")),
                    ("userTurnId", json!("meta-canceled")),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("missing")),
                    ("userTurnId", json!("meta-missing")),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("hist handled")),
                    ("userTurnId", json!("hist-handled")),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("asst ended")),
                    ("userTurnId", json!("asst-ended")),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("steered applied")),
                    ("userTurnId", json!("steer-applied")),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("fresh after stale")),
                    ("userTurnId", json!("fresh-1")),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("refused steer")),
                    ("userTurnId", json!("steer-pending")),
                ],
            );

            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([
                    ("lastHandledUserMsgId".to_string(), json!("meta-handled")),
                    ("lastCanceledTurn".to_string(), json!("meta-canceled")),
                    (
                        "missingHistoryUserMsgIds".to_string(),
                        json!({ "meta-missing": true }),
                    ),
                    (
                        "steerTurnStatuses".to_string(),
                        json!({
                            "steer-applied": "processing",
                            "steer-pending": "pending",
                        }),
                    ),
                    (
                        "queuePromotionLedger".to_string(),
                        json!({
                            "queue:consumed-1": {
                                "queueCid": cid_consumed,
                                "userTurnId": "consumed-1",
                                "state": "queue_consumed",
                                "updatedAt": 1
                            }
                        }),
                    ),
                ]),
            )
            .expect("write meta");

            // The offered head is stale. Its removal must leave the next head untouched.
            assert_eq!(
                promote_after_stop(&hub, &ws, sid, is_roost, "consumed-1", 10_000),
                None
            );
            assert_eq!(read_mq(&hub, &ws, sid)[0].1["userTurnId"], "meta-handled");
            assert_eq!(read_history(&hub, &ws, sid, is_roost).len(), 2);

            // All stale/handled/consumed/applied items are retired without replay,
            // legacy lastCanceledTurn pauses and retains its queued draft,
            // and fresh-1 behind them promotes cleanly.
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T1", Some(10_000)),
                Some("fresh-1".to_string())
            );
            // Refused steer ("steer-pending") is held rather than promoted or dropped.
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T2", Some(10_001)),
                None
            );
            let remaining = read_mq(&hub, &ws, sid);
            assert_eq!(remaining.len(), 2);
            assert_eq!(remaining[0].1["userTurnId"], "meta-canceled");
            assert_eq!(remaining[0].1["paused"], true);
            assert_eq!(remaining[1].1["userTurnId"], "steer-pending");

            let history = read_history(&hub, &ws, sid, is_roost);
            assert_eq!(history.len(), 3);
            assert_eq!(history[2]["id"], "fresh-1");
        }
    }

    #[test]
    fn retry_after_history_write_interruption_neither_overwrites_nor_resends() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_retry".to_string()));
            let ws = WorkspaceId("ws_retry".to_string());
            let sid = "s_retry";

            // Case 1: History committed before activation or queue deletion; retry repairs activation
            // without duplicating or overwriting original history entry.
            let cid = push_mq_item(
                &hub,
                &ws,
                sid,
                &[("task", json!("new payload must not overwrite"))],
            );
            let stable_id = format!("queued-{cid}");
            let original = json!({
                "id": stable_id,
                "role": "user",
                "status": "pending",
                "timestamp": "ORIGINAL_TS",
                "items": [{ "type": "text", "text": "original text" }],
            });
            if is_roost {
                roost_append_raw_entry(&hub, &ws, sid, &original).expect("roost seed");
            } else {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load");
                let before = doc.oplog_vv();
                let m = doc
                    .get_list("history")
                    .push_container(LoroMap::new())
                    .expect("push");
                for (k, v) in original.as_object().expect("obj") {
                    m.insert(k.as_str(), json_to_loro_value(v)).expect("ins");
                }
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }

            // While another pending activation ("other") owns latestUserMsgId, retry must hold.
            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([("latestUserMsgId".to_string(), json!("other"))]),
            )
            .expect("other pending");
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "RETRY_TS", Some(5_000)),
                None
            );
            assert_eq!(read_mq(&hub, &ws, sid).len(), 1);

            // Once "other" settles, retry repairs activation and deletes mq without overwriting.
            update_loro_session_meta_fields(
                &hub,
                &ws,
                sid,
                &BTreeMap::from([("lastHandledUserMsgId".to_string(), json!("other"))]),
            )
            .expect("settle other");
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "RETRY_TS", Some(5_001)),
                Some(stable_id.clone())
            );
            assert!(read_mq(&hub, &ws, sid).is_empty());

            let history = read_history(&hub, &ws, sid, is_roost);
            assert_eq!(history.len(), 1);
            assert_eq!(history[0]["timestamp"], "ORIGINAL_TS");
            assert_eq!(history[0]["items"][0]["text"], "original text");

            // Case 2: Interrupted after activation_published (before mq deletion) -> retry only
            // cleans up mq and returns None without resending.
            let cid2 = push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("new overwrite attempt")),
                    ("userTurnId", json!("turn-act-pub")),
                ],
            );
            let original2 = json!({
                "id": "turn-act-pub",
                "role": "user",
                "status": "pending",
                "timestamp": "ORIG_2",
                "items": [{ "type": "text", "text": "orig 2" }],
            });
            if is_roost {
                roost_append_raw_entry(&hub, &ws, sid, &original2).expect("roost seed 2");
            } else {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load 2");
                let before = doc.oplog_vv();
                let m = doc
                    .get_list("history")
                    .push_container(LoroMap::new())
                    .expect("push 2");
                for (k, v) in original2.as_object().expect("obj 2") {
                    m.insert(k.as_str(), json_to_loro_value(v)).expect("ins 2");
                }
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit 2");
            }
            update_loro_session_meta_fields(
                &hub,
                &ws,
                sid,
                &BTreeMap::from([
                    ("latestUserMsgId".to_string(), json!("turn-act-pub")),
                    (
                        "queuePromotionLedger".to_string(),
                        json!({
                            "queue:turn-act-pub": {
                                "queueCid": cid2,
                                "userTurnId": "turn-act-pub",
                                "state": "activation_published",
                                "updatedAt": 5_002
                            }
                        }),
                    ),
                ]),
            )
            .expect("publish activation state");

            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "RETRY_2", Some(5_003)),
                None
            );
            assert!(read_mq(&hub, &ws, sid).is_empty());
            let history_after = read_history(&hub, &ws, sid, is_roost);
            assert_eq!(history_after.len(), 2);
            assert_eq!(history_after[1]["timestamp"], "ORIG_2");
            assert_eq!(history_after[1]["items"][0]["text"], "orig 2");
        }
    }

    #[test]
    fn cancel_request_pauses_matching_queue_draft_and_editing_without_timestamp_retains() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_cancel".to_string()));
            let ws = WorkspaceId("ws_cancel".to_string());
            let sid = "s_cancel";
            write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).expect("init meta");

            let cid_canceled = push_mq_item(&hub, &ws, sid, &[("task", json!("stop me"))]);
            let canceled_turn_id = format!("queued-{cid_canceled}");
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("editing without startedAt")),
                    ("userTurnId", json!("edit-no-ts")),
                    ("isEditing", json!(true)),
                ],
            );
            push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("behind edit")),
                    ("userTurnId", json!("after")),
                ],
            );

            // Set cancelRequest targeting the first queued item's queued-${cid}.
            {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load");
                let before = doc.oplog_vv();
                let cancel_map = doc.get_map("cancelRequest");
                cancel_map
                    .insert("turnId", canceled_turn_id.as_str())
                    .expect("turnId");
                cancel_map.insert("pauseInbox", true).expect("pauseInbox");
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }

            // First item is paused & retained; editing item without editingStartedAt holds queue.
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T1", Some(1_000)),
                None
            );
            let mq = read_mq(&hub, &ws, sid);
            assert_eq!(mq.len(), 3);
            assert_eq!(mq[0].1["paused"], true);
            assert_eq!(mq[1].1["userTurnId"], "edit-no-ts");
            assert_eq!(mq[2].1["userTurnId"], "after");
        }
    }

    #[test]
    fn legacy_last_canceled_turn_pauses_and_retains_queue_draft() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_legacy_cancel".to_string()));
            let ws = WorkspaceId("ws_legacy_cancel".to_string());
            let sid = "s_legacy_cancel";

            let cid_canceled = push_mq_item(&hub, &ws, sid, &[("task", json!("legacy canceled"))]);
            let canceled_turn_id = format!("queued-{cid_canceled}");
            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([(
                    "lastCanceledTurn".to_string(),
                    json!(canceled_turn_id.clone()),
                )]),
            )
            .expect("write meta");

            // Legacy lastCanceledTurn (plain turn id without "cancel-request:" prefix)
            // must pause and retain the matching queued draft rather than dropping it.
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T1", Some(2_000)),
                None
            );
            let mq = read_mq(&hub, &ws, sid);
            assert_eq!(mq.len(), 1);
            assert_eq!(mq[0].0, cid_canceled);
            assert_eq!(mq[0].1["paused"], true);

            // Re-running promote continues retaining the paused draft without replay.
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T2", Some(2_001)),
                None
            );
            let mq_again = read_mq(&hub, &ws, sid);
            assert_eq!(mq_again.len(), 1);
            assert_eq!(mq_again[0].0, cid_canceled);
            assert_eq!(mq_again[0].1["paused"], true);
        }
    }

    #[test]
    fn roost_retry_after_history_write_stops_on_newest_page_without_full_scan() {
        let hub = LoroEngineHub::in_memory(MachineId("m_roost_fast".to_string()));
        let ws = WorkspaceId("ws_roost_fast".to_string());
        let sid = "s_roost_fast";
        write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).expect("init meta");

        for i in 0..270usize {
            roost_append_raw_entry(
                &hub,
                &ws,
                sid,
                &json!({
                    "id": format!("old-{i}"),
                    "role": "user",
                    "status": "handled",
                }),
            )
            .expect("seed old turn");
        }

        let cid = push_mq_item(&hub, &ws, sid, &[("task", json!("latest queued"))]);
        let stable_id = format!("queued-{cid}");
        roost_append_raw_entry(
            &hub,
            &ws,
            sid,
            &json!({
                "id": stable_id,
                "role": "user",
                "status": "pending",
                "timestamp": "KEEP_ME",
            }),
        )
        .expect("seed recent pending turn");

        assert_eq!(
            promote(&hub, &ws, sid, true, "fb", "NEW_TS", Some(2_000)),
            Some(stable_id.clone())
        );
        assert!(read_mq(&hub, &ws, sid).is_empty());
        let state = find_roost_queued_turn_state(&hub, &ws, sid, &stable_id)
            .expect("find recent turn state");
        assert!(state.user_exists);
        assert_eq!(state.user_status.as_deref(), Some("pending"));
        let all = roost_read_raw_entries(&hub, &ws, sid).expect("read roost");
        assert_eq!(all.len(), 271);
        assert_eq!(all[270]["timestamp"], "KEEP_ME");
    }

    #[test]
    fn auto_promote_honors_queue_paused_while_explicit_offer_and_resume_still_work() {
        for is_roost in [false, true] {
            let hub = LoroEngineHub::in_memory(MachineId("m_queue_paused".to_string()));
            let ws = WorkspaceId("ws_queue_paused".to_string());
            let sid = "s_queue_paused";

            let cid = push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("stopped draft")),
                    ("userTurnId", json!("u-q1")),
                ],
            );
            write_session_meta_entry(
                &hub,
                &ws,
                sid,
                true,
                &BTreeMap::from([("queuePaused".to_string(), json!(true))]),
            )
            .expect("write paused workspace meta");
            {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load doc");
                let before = doc.oplog_vv();
                doc.get_map("meta")
                    .insert("queuePaused", true)
                    .expect("set doc meta queuePaused");
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }

            // 1. Automatic promotion (expected_user_turn_id == None) must stay paused even if
            //    the mq row itself was left without `paused: true` (e.g. upgraded from an older
            //    cloud canonical Stop).
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T1", Some(1_000)),
                None
            );
            let mq = read_mq(&hub, &ws, sid);
            assert_eq!(mq.len(), 1);
            assert_eq!(mq[0].0, cid);

            // 2. Explicit RPC offer targeting that exact userTurnId must still be allowed.
            let cid2 = push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("explicit offer")),
                    ("userTurnId", json!("u-q2")),
                ],
            );
            assert_eq!(
                promote_first_queued_message(
                    &hub,
                    &ws,
                    sid,
                    is_roost,
                    "fb",
                    "T2",
                    Some(1_001),
                    Some("u-q1"),
                )
                .expect("explicit offer promote"),
                Some("u-q1".to_string())
            );
            let mq_after_offer = read_mq(&hub, &ws, sid);
            assert_eq!(mq_after_offer.len(), 1);
            assert_eq!(mq_after_offer[0].0, cid2);

            // 3. Automatic promotion still stays paused for remaining unpaused item u-q2 while
            //    doc meta.queuePaused == true.
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T3", Some(1_002)),
                None
            );
            assert_eq!(read_mq(&hub, &ws, sid).len(), 1);

            // 4. Clearing doc meta.queuePaused = false (as client resume/send does) resumes
            //    automatic promotion even if workspace-meta.queuePaused hasn't refreshed yet.
            {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load doc");
                let before = doc.oplog_vv();
                doc.get_map("meta")
                    .insert("queuePaused", false)
                    .expect("clear doc meta queuePaused");
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T4", Some(1_003)),
                Some("u-q2".to_string())
            );
            assert!(read_mq(&hub, &ws, sid).is_empty());

            // 5. Fallback: if doc meta.queuePaused is absent, workspace-meta.queuePaused == true
            //    still blocks automatic promotion.
            let _cid3 = push_mq_item(
                &hub,
                &ws,
                sid,
                &[
                    ("task", json!("meta-only paused")),
                    ("userTurnId", json!("u-q3")),
                ],
            );
            {
                let (room, doc) = load_session_doc(&hub, &ws, sid).expect("load doc");
                let before = doc.oplog_vv();
                doc.get_map("meta")
                    .delete("queuePaused")
                    .expect("delete doc meta queuePaused");
                commit_session_doc_delta(&hub, &ws, &room, &doc, &before).expect("commit");
            }
            assert_eq!(
                promote(&hub, &ws, sid, is_roost, "fb", "T5", Some(1_004)),
                None
            );
            assert_eq!(read_mq(&hub, &ws, sid).len(), 1);
        }
    }
}
