use super::{
    append_json_streaming_text, append_streaming_text_item, commit_session_doc_delta,
    find_history_entry_map, json_to_loro_value, load_session_doc, loro_to_json,
    read_session_doc_mq_rows, retry_roost_locked_write, roost_append_raw_entry_locked,
    roost_read_raw_entries,
};
use crate::hub::LoroEngineHub;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro::{ContainerTrait, LoroList, LoroMap, LoroMovableList, ValueOrContainer};
use serde_json::{Value, json};

fn map_loro_err<E: std::fmt::Display>(err: E) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

fn entry_text(entry: &Value) -> Option<&str> {
    entry
        .get("inputConfig")
        .and_then(|cfg| cfg.get("prompt"))
        .and_then(Value::as_str)
        .or_else(|| entry.get("text").and_then(Value::as_str))
}

fn find_roost_user_turn(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
) -> PortResult<Option<Value>> {
    match super::roost::roost_read_raw_entry(hub, workspace_id, session_id, turn_id)? {
        None => Ok(None),
        Some(existing)
            if existing.get("role").and_then(Value::as_str) == Some("user")
                && existing.get("id").and_then(Value::as_str) == Some(turn_id) =>
        {
            Ok(Some(existing))
        }
        // Mixed user/non-user duplicate history: the latest entry for `turn_id` is not a user
        // turn, so fall back to the full reverse scan to avoid missing an older user entry.
        Some(_) => Ok(roost_read_raw_entries(hub, workspace_id, session_id)?
            .into_iter()
            .rev()
            .find(|existing| {
                existing.get("role").and_then(Value::as_str) == Some("user")
                    && existing.get("id").and_then(Value::as_str) == Some(turn_id)
            })),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn append_user_turn_to_loro_history(
    history: &LoroList,
    turn_id: &str,
    user_id: &str,
    author: Option<&Value>,
    status: &str,
    text: &str,
    items: Option<&[Value]>,
    input_config: &Value,
    timestamp: &str,
    e2ee_intent: Option<&str>,
    derived_from: Option<&Value>,
) -> PortResult<(bool, String)> {
    if let Some(existing_map) = find_history_entry_map(history, turn_id) {
        let existing = loro_to_json(&existing_map.get_deep_value());
        if existing.get("role").and_then(Value::as_str) == Some("user") {
            let existing_text = entry_text(&existing).unwrap_or("");
            if existing_text != text {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!("User turn '{turn_id}' already exists with different content"),
                ));
            }
            let existing_status = existing
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending")
                .to_string();
            return Ok((false, existing_status));
        }
    }

    let map = history
        .push_container(LoroMap::new())
        .map_err(map_loro_err)?;
    map.insert("id", turn_id).map_err(map_loro_err)?;
    map.insert("role", "user").map_err(map_loro_err)?;
    map.insert("status", status).map_err(map_loro_err)?;
    map.insert("finished", true).map_err(map_loro_err)?;
    map.insert("read", false).map_err(map_loro_err)?;
    map.insert("timestamp", timestamp).map_err(map_loro_err)?;
    if !user_id.trim().is_empty() {
        map.insert("userId", user_id.trim()).map_err(map_loro_err)?;
    }
    if let Some(author) = author.filter(|v| v.is_object()) {
        map.insert("author", json_to_loro_value(author))
            .map_err(map_loro_err)?;
    }
    map.insert("inputConfig", json_to_loro_value(input_config))
        .map_err(map_loro_err)?;
    if let Some(intent) = e2ee_intent.filter(|s| !s.is_empty()) {
        map.insert("e2eeIntent", intent).map_err(map_loro_err)?;
    }
    if let Some(derived) = derived_from.filter(|v| v.is_object()) {
        map.insert("derivedFrom", json_to_loro_value(derived))
            .map_err(map_loro_err)?;
    }
    map.insert_container("fileDiff", LoroList::new())
        .map_err(map_loro_err)?;
    if let Some(items) = items {
        map.insert("items", json_to_loro_value(&Value::Array(items.to_vec())))
            .map_err(map_loro_err)?;
    } else {
        append_streaming_text_item(&map, "text", text)?;
    }
    Ok((true, status.to_string()))
}

/// The Roost history entry of one user turn.
#[allow(clippy::too_many_arguments)]
pub(crate) fn user_turn_entry(
    turn_id: &str,
    user_id: &str,
    author: Option<&Value>,
    status: &str,
    text: &str,
    items: Option<&[Value]>,
    input_config: &Value,
    timestamp: &str,
    e2ee_intent: Option<&str>,
    derived_from: Option<&Value>,
) -> Value {
    let mut entry = json!({
        "id": turn_id,
        "role": "user",
        "status": status,
        "finished": true,
        "read": false,
        "timestamp": timestamp,
        "inputConfig": input_config,
        "fileDiff": [],
    });
    if !user_id.trim().is_empty() {
        entry["userId"] = json!(user_id.trim());
    }
    if let Some(author) = author.filter(|v| v.is_object()) {
        entry["author"] = author.clone();
    }
    if let Some(intent) = e2ee_intent.filter(|s| !s.is_empty()) {
        entry["e2eeIntent"] = json!(intent);
    }
    if let Some(derived) = derived_from.filter(|v| v.is_object()) {
        entry["derivedFrom"] = derived.clone();
    }
    if let Some(items) = items {
        entry["items"] = Value::Array(items.to_vec());
    } else {
        append_json_streaming_text(&mut entry, "text", text);
    }
    entry
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn append_user_turn_to_roost_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
    user_id: &str,
    author: Option<&Value>,
    status: &str,
    text: &str,
    items: Option<&[Value]>,
    input_config: &Value,
    timestamp: &str,
    e2ee_intent: Option<&str>,
    derived_from: Option<&Value>,
    doc_guard: &parking_lot::MutexGuard<'_, ()>,
) -> PortResult<String> {
    retry_roost_locked_write(
        || {
            if let Some(existing) = find_roost_user_turn(hub, workspace_id, session_id, turn_id)? {
                let existing_text = entry_text(&existing).unwrap_or("");
                if existing_text != text {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        format!("User turn '{turn_id}' already exists with different content"),
                    ));
                }
                return Ok(existing
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("pending")
                    .to_string());
            }

            let entry = user_turn_entry(
                turn_id,
                user_id,
                author,
                status,
                text,
                items,
                input_config,
                timestamp,
                e2ee_intent,
                derived_from,
            );
            roost_append_raw_entry_locked(hub, workspace_id, session_id, &entry, doc_guard)?;
            Ok(status.to_string())
        },
        doc_guard,
    )
}

pub(crate) fn enqueue_mq_item(mq: &LoroMovableList, item: &Value) -> PortResult<Option<String>> {
    let target_turn_id = item
        .get("userTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_op_id = item
        .get("operationId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    for idx in 0..mq.len() {
        let existing_val = match mq.get(idx) {
            Some(ValueOrContainer::Container(c)) => match c.into_map() {
                Ok(m) => loro_to_json(&m.get_deep_value()),
                Err(_) => continue,
            },
            Some(ValueOrContainer::Value(v)) => loro_to_json(&v),
            None => continue,
        };
        let same_turn = target_turn_id.is_some()
            && existing_val.get("userTurnId").and_then(Value::as_str) == target_turn_id;
        let same_op = target_op_id.is_some()
            && existing_val.get("operationId").and_then(Value::as_str) == target_op_id;
        if same_turn || same_op {
            return Ok(Some("queued".to_string()));
        }
    }

    let Some(obj) = item.as_object() else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "mq item must be a JSON object",
        ));
    };
    let map = mq.push_container(LoroMap::new()).map_err(map_loro_err)?;
    for (k, v) in obj {
        map.insert(k, json_to_loro_value(v)).map_err(map_loro_err)?;
    }
    let cid = map.id().to_string();
    Ok(Some(cid))
}

pub(crate) fn has_ready_mq_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<bool> {
    let Some(rows) = read_session_doc_mq_rows(hub, workspace_id, session_id)? else {
        return Ok(false);
    };
    for value in rows {
        let paused = value.get("paused").and_then(Value::as_bool) == Some(true);
        let editing = value.get("isEditing").and_then(Value::as_bool) == Some(true);
        if !paused && !editing {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn read_mq_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Vec<Value>> {
    let (_room, doc) = load_session_doc(hub, workspace_id, session_id)?;
    let mq = doc.get_movable_list("mq");
    let mut out = Vec::with_capacity(mq.len());
    for idx in 0..mq.len() {
        let mut val = match mq.get(idx) {
            Some(ValueOrContainer::Container(c)) => match c.into_map() {
                Ok(m) => {
                    let mut v = loro_to_json(&m.get_deep_value());
                    if let Some(obj) = v.as_object_mut() {
                        obj.insert("_queueCid".to_string(), json!(m.id().to_string()));
                    }
                    v
                }
                Err(_) => continue,
            },
            Some(ValueOrContainer::Value(v)) => loro_to_json(&v),
            None => continue,
        };
        if val.is_object() {
            out.push(val);
        } else if let Some(s) = val.take().as_str() {
            out.push(json!({ "task": s }));
        }
    }
    Ok(out)
}

pub(crate) fn interrupt_queued_turn(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    user_turn_id: &str,
    assistant_turn_id: &str,
    previous_request_id: Option<&str>,
    request_id: &str,
) -> PortResult<bool> {
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    let (room, doc) = load_session_doc(hub, workspace_id, session_id)?;
    let cancel = doc.get_map("cancelRequest");
    let current = loro_to_json(&cancel.get_deep_value());
    if current.get("id").and_then(Value::as_str) != previous_request_id {
        return Ok(false);
    }
    let queue = loro_to_json(&doc.get_movable_list("mq").get_deep_value());
    if !queue.as_array().is_some_and(|items| {
        items.iter().any(|item| {
            item.get("userTurnId").and_then(Value::as_str) == Some(user_turn_id)
                && item.get("paused").and_then(Value::as_bool) != Some(true)
                && item.get("isEditing").and_then(Value::as_bool) != Some(true)
        })
    }) {
        return Ok(false);
    }
    let before_vv = doc.oplog_vv();
    cancel
        .insert("turnId", assistant_turn_id)
        .map_err(map_loro_err)?;
    cancel.insert("pauseInbox", false).map_err(map_loro_err)?;
    cancel.insert("id", request_id).map_err(map_loro_err)?;
    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
    Ok(true)
}

pub(crate) fn commit_mq_enqueue_only(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    item: &Value,
) -> PortResult<Option<String>> {
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    let target_turn_id = item
        .get("userTurnId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if is_roost
        && let Some(tid) = target_turn_id
        && find_roost_user_turn(hub, workspace_id, session_id, tid)?.is_some()
    {
        return Ok(Some("already_in_history".to_string()));
    }
    let (room, doc) = load_session_doc(hub, workspace_id, session_id)?;
    if !is_roost && let Some(tid) = target_turn_id {
        let history = doc.get_list("history");
        if find_history_entry_map(&history, tid).is_some() {
            return Ok(Some("already_in_history".to_string()));
        }
    }
    let before_vv = doc.oplog_vv();
    let mq = doc.get_movable_list("mq");
    let res = enqueue_mq_item(&mq, item)?;
    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
    Ok(res)
}

/// Remove a not-yet-promoted queued entry from `mq` under `session_doc_lock`.
/// Only a committed removal returns `withdrawn`. The human path distinguishes
/// an already started turn or another author from a missing draft.
pub(crate) fn commit_mq_withdraw_only(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    is_roost: bool,
    operation_id: &str,
    turn_id: &str,
    user_draft: Option<(&str, &str)>,
) -> PortResult<Option<String>> {
    let target_turn_id = turn_id.trim();
    let target_op_id = operation_id.trim();
    if target_turn_id.is_empty() && target_op_id.is_empty() {
        return Ok(None);
    }
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    if is_roost
        && !target_turn_id.is_empty()
        && roost_read_raw_entries(hub, workspace_id, session_id)?
            .iter()
            .any(|entry| {
                entry.get("role").and_then(Value::as_str) == Some("user")
                    && entry.get("id").and_then(Value::as_str) == Some(target_turn_id)
            })
    {
        return Ok(user_draft.map(|_| "already_started".to_owned()));
    }
    let (room, doc) = load_session_doc(hub, workspace_id, session_id)?;
    let meta = loro_to_json(&doc.get_map("meta").get_deep_value());
    if !target_turn_id.is_empty()
        && meta.get("processingUserMsgId").and_then(Value::as_str) == Some(target_turn_id)
    {
        return Ok(user_draft.map(|_| "already_started".to_owned()));
    }
    if !target_op_id.is_empty()
        && matches!(
            meta.get("queuePromotionLedger")
                .and_then(|ledger| ledger.get(target_op_id))
                .and_then(|entry| entry.get("state"))
                .and_then(Value::as_str),
            Some("promoted" | "history_accepted" | "activation_published" | "queue_consumed")
        )
    {
        return Ok(user_draft.map(|_| "already_started".to_owned()));
    }
    if !is_roost
        && !target_turn_id.is_empty()
        && find_history_entry_map(&doc.get_list("history"), target_turn_id).is_some()
    {
        return Ok(user_draft.map(|_| "already_started".to_owned()));
    }

    let before_vv = doc.oplog_vv();
    let mq = doc.get_movable_list("mq");
    let mut matching_indices = Vec::new();
    for idx in 0..mq.len() {
        let existing_val = match mq.get(idx) {
            Some(ValueOrContainer::Container(c)) => {
                if user_draft.is_some_and(|(cid, _)| cid != c.id().to_string()) {
                    continue;
                }
                let Ok(map) = c.into_map() else { continue };
                loro_to_json(&map.get_deep_value())
            }
            Some(ValueOrContainer::Value(v)) if user_draft.is_none() => loro_to_json(&v),
            _ => continue,
        };
        if let Some((_, uid)) = user_draft
            && (existing_val["userId"].as_str() != Some(uid)
                || (!existing_val["author"].is_null() && existing_val["author"]["kind"] != "human"))
        {
            return Ok(Some("not_owner".to_string()));
        }
        let same_turn = !target_turn_id.is_empty()
            && existing_val.get("userTurnId").and_then(Value::as_str) == Some(target_turn_id);
        let same_op = !target_op_id.is_empty()
            && existing_val.get("operationId").and_then(Value::as_str) == Some(target_op_id);
        if same_turn || same_op {
            matching_indices.push(idx);
        }
    }
    if matching_indices.is_empty() {
        return Ok(None);
    }
    for idx in matching_indices.into_iter().rev() {
        mq.delete(idx, 1).map_err(map_loro_err)?;
    }
    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
    Ok(Some("withdrawn".to_string()))
}
