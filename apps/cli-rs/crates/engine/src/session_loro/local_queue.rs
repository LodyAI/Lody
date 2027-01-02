//! The local human queue shares the Session lock, row identity and control
//! receipts used by promotion. Only scalar fields leave the queue reader.
use super::{
    commit_session_doc_delta, json_to_loro_value, load_session_doc, loro_to_json,
    write::enqueue_mq_item,
};
use crate::hub::LoroEngineHub;
use lody_ports::{
    PortError, PortErrorKind, PortResult, WorkspaceId,
    data_plane::{LocalDraftSaveContent, LocalQueueEditOp, LocalQueueOp, LocalQueueState},
};
use loro::{ContainerTrait, LoroMap, LoroMovableList, ValueOrContainer};
use loro_repo_engine::RoomKey;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const PAGE_ROWS: usize = 16;
const PREVIEW_BYTES: usize = 256;
const MAX_EDIT_TEXT_BYTES: usize = 32 * 1024;
/// Matches `EDITING_LEASE_MS` in `session_loro/queue.rs` and TS `doc.ts`.
const EDITING_LEASE_MS: u64 = 5 * 60 * 1000;

fn failure(e: impl std::fmt::Display) -> PortError {
    PortError::new(PortErrorKind::Internal, e.to_string())
}

fn invalid() -> PortError {
    PortError::new(PortErrorKind::InvalidInput, "invalid local draft")
}

fn row_at(queue: &LoroMovableList, idx: usize) -> Option<LoroMap> {
    let ValueOrContainer::Container(container) = queue.get(idx)? else {
        return None;
    };
    container.into_map().ok()
}

fn field(row: &LoroMap, key: &str) -> Value {
    row.get(key)
        .map_or(Value::Null, |v| loro_to_json(&v.get_deep_value()))
}

fn require_owner(row: &LoroMap, uid: &str) -> PortResult<()> {
    let author = field(row, "author");
    if field(row, "userId") != uid
        || (!author.is_null() && author["kind"] != "human")
        || !field(row, "derivedFrom").is_null()
        || !field(row, "e2eeIntent").is_null()
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "draft owner changed",
        ));
    }
    Ok(())
}

fn by_cid(queue: &LoroMovableList, cid: &str) -> Option<usize> {
    (0..queue.len()).find(|&idx| row_at(queue, idx).is_some_and(|row| row.id().to_string() == cid))
}

fn check_frozen_config(
    row: &LoroMap,
    expected_task: &Value,
    expected_cfg: &Value,
    strict: bool,
) -> PortResult<()> {
    if field(row, "task") != *expected_task {
        return Err(invalid());
    }
    if (strict || expected_cfg.get("cliType").is_some())
        && field(row, "acpSessionConfig") != *expected_cfg
    {
        return Err(invalid());
    }
    Ok(())
}

pub(crate) fn page(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    uid: &str,
    after: Option<&str>,
) -> PortResult<Value> {
    let Some(doc) = hub.read_doc_replica(ws, &RoomKey::doc(format!("session-{sid}")))? else {
        if after.is_some() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "draft cursor expired",
            ));
        }
        return Ok(json!({"items":[],"next":null}));
    };
    let queue = doc.get_movable_list("mq");
    let start = match after {
        None => 0,
        Some(cid) => by_cid(&queue, cid)
            .map(|idx| idx + 1)
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "draft cursor expired"))?,
    };
    let mut items = Vec::<Value>::new();
    let mut next = None;
    for idx in start..queue.len() {
        let Some(row) = row_at(&queue, idx) else {
            continue;
        };
        if require_owner(&row, uid).is_err() {
            continue;
        }
        let Value::String(input_id) = field(&row, "userTurnId") else {
            continue;
        };
        if input_id.trim().is_empty() || input_id.len() > 256 {
            continue;
        }
        if items.len() == PAGE_ROWS {
            next = items.last().map(|last| last["queueItemId"].clone());
            break;
        }
        let task = field(&row, "task");
        let text = task.as_str().unwrap_or_default();
        let end = text.floor_char_boundary(PREVIEW_BYTES);
        items.push(json!({
            "queueItemId":row.id().to_string(), "inputId":input_id,
            "text":&text[..end], "truncated":end != text.len(),
            "paused":field(&row,"paused") == true, "editing":field(&row,"isEditing") == true,
        }));
    }
    Ok(json!({"items":items,"next":next}))
}

pub(crate) fn apply(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    uid: &str,
    id: &str,
    op: LocalQueueOp<'_>,
) -> PortResult<LocalQueueState> {
    use LocalQueueOp::*;
    use LocalQueueState::*;
    if uid.trim().is_empty() || id.trim().is_empty() || id.len() > 256 {
        return Err(invalid());
    }
    let lock = hub.session_doc_lock(ws, sid);
    let _guard = lock.lock();
    let (room, doc) = if matches!(op, Lookup { .. }) {
        let room = RoomKey::doc(format!("session-{sid}"));
        let Some(doc) = hub.read_doc_replica(ws, &room)? else {
            return Ok(Missing);
        };
        (room, doc)
    } else {
        load_session_doc(hub, ws, sid)?
    };
    let queue = doc.get_movable_list("mq");
    let before_vv = doc.oplog_vv();
    if let PauseAfterStop = op {
        let mut changed = false;
        for idx in 0..queue.len() {
            if let Some(row) = row_at(&queue, idx)
                && require_owner(&row, uid).is_ok()
                && field(&row, "paused") != true
            {
                row.insert("paused", true).map_err(failure)?;
                changed = true;
            }
        }
        if !changed {
            return Ok(Missing);
        }
        commit_session_doc_delta(hub, ws, &room, &doc, &before_vv)?;
        return Ok(Changed);
    }
    let receipts = doc.get_map("humanInputReceipts");
    let receipt = field(&receipts, id);
    if !receipt.is_null() && receipt["userId"] != uid {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "input owner changed",
        ));
    }
    let owned_reserved = super::input_queue::reserved(&doc, id);
    if owned_reserved && !matches!(op, Lookup { .. }) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "input id reserved by owned queue",
        ));
    }
    let existing = (0..queue.len()).find_map(|idx| {
        let row = row_at(&queue, idx)?;
        (field(&row, "userTurnId") == id).then_some((idx, row))
    });
    if let Some((_, row)) = &existing {
        require_owner(row, uid)?;
    }
    match op {
        PauseAfterStop => return Err(invalid()),
        Lookup { expected } => {
            if let Some((_, row)) = existing {
                if let Some(original) = expected {
                    check_frozen_config(&row, &original["prompt"], original, false)?;
                }
                return Ok(Queued);
            }
            if owned_reserved {
                let owned_queue = doc.get_movable_list("inputQueue");
                let queued_owned = (0..owned_queue.len()).any(|idx| {
                    owned_queue.get(idx).is_some_and(|raw| {
                        let row = super::loro_to_json(&raw.get_deep_value());
                        row.get("inputId").and_then(Value::as_str) == Some(id)
                    })
                });
                return Ok(if queued_owned { Queued } else { Receipt });
            }
            return Ok(if receipt.is_null() { Missing } else { Receipt });
        }
        Enqueue { item, first } => {
            let media = item["acpSessionConfig"]["inputBlocks"]
                .as_array()
                .is_some_and(|blocks| {
                    blocks.iter().any(|block| {
                        matches!(
                            block["type"].as_str(),
                            Some("image" | "local_attachment" | "file")
                        )
                    })
                });
            if item["userId"] != uid
                || item["userTurnId"] != id
                || item["task"]
                    .as_str()
                    .is_none_or(|text| text.trim().is_empty() && !media)
            {
                return Err(invalid());
            }
            if let Some((_, row)) = existing {
                check_frozen_config(&row, &item["task"], &item["acpSessionConfig"], true)?;
                return Ok(Queued);
            }
            if !receipt.is_null() {
                return Ok(Receipt);
            }
            if enqueue_mq_item(&queue, item)?
                .as_deref()
                .is_none_or(|cid| cid == "queued")
            {
                return Err(invalid());
            }
            if first && queue.len() > 1 {
                queue.mov(queue.len() - 1, 0).map_err(failure)?;
            }
        }
        LinkSteer { assistant_id } => {
            if existing.is_some() || !receipt.is_null() {
                return Ok(Receipt);
            }
            doc.get_map("lodySteerLinks")
                .insert(
                    id,
                    json_to_loro_value(&json!({"targetId":assistant_id,"mode":"native"})),
                )
                .map_err(failure)?;
        }
        Withdraw { cid } | Move { cid, .. } | Send { cid, .. } => {
            let Some((idx, row)) = existing else {
                return Ok(Missing);
            };
            if row.id().to_string() != cid || field(&row, "isEditing") == true {
                return Ok(Missing);
            }
            // A partially completed promotion can leave both the queue row
            // and the committed user message. The message already owns it.
            let (admitted, _, finished) = super::roost_find_queued_turn_status(hub, ws, sid, id)?;
            if admitted || finished {
                return Ok(Missing);
            }
            if let Move { before, .. } = op {
                let target = match before {
                    Some(other) => {
                        let Some(at) = by_cid(&queue, other) else {
                            return Ok(Missing);
                        };
                        at - usize::from(at > idx)
                    }
                    None => queue.len() - 1,
                };
                if target != idx {
                    queue.mov(idx, target).map_err(failure)?;
                }
            } else if let Send {
                timestamp,
                resumed_id,
                ..
            } = op
            {
                // Stop retains the original receipt. Legacy resend mints a fresh ID
                // (`resumed_id: Some`). `queue/promote` passes `None` to reuse the
                // queued row's original `inputId` without minting a replacement.
                if field(&row, "paused") == true {
                    if let Some(new_id) = resumed_id {
                        if new_id == id
                            || new_id.trim().is_empty()
                            || new_id.len() > 256
                            || !field(&receipts, new_id).is_null()
                        {
                            return Err(invalid());
                        }
                        row.insert("userTurnId", new_id).map_err(failure)?;
                        if !field(&row, "operationId").is_null() {
                            row.delete("operationId").map_err(failure)?;
                        }
                        receipts
                            .insert(new_id, json_to_loro_value(&json!({"userId":uid})))
                            .map_err(failure)?;
                    }
                    row.insert("timestamp", timestamp).map_err(failure)?;
                    row.insert("paused", false).map_err(failure)?;
                }
                if idx != 0 {
                    queue.mov(idx, 0).map_err(failure)?;
                }
            } else {
                queue.delete(idx, 1).map_err(failure)?;
            }
        }
    }
    if receipt.is_null() {
        receipts
            .insert(id, json_to_loro_value(&json!({"userId":uid})))
            .map_err(failure)?;
    }
    commit_session_doc_delta(hub, ws, &room, &doc, &before_vv)?;
    Ok(Changed)
}

fn conflict(message: &'static str) -> PortError {
    PortError::new(PortErrorKind::Conflict, message)
}

fn not_found(message: &'static str) -> PortError {
    PortError::new(PortErrorKind::NotFound, message)
}

fn parse_u64_json(val: &Value) -> Option<u64> {
    val.as_u64().or_else(|| {
        val.as_f64()
            .filter(|f| f.is_finite() && *f >= 0.0)
            .map(|f| f as u64)
    })
}

fn has_media_blocks(cfg: &Value) -> bool {
    cfg["inputBlocks"].as_array().is_some_and(|blocks| {
        blocks.iter().any(|block| {
            matches!(
                block["type"].as_str(),
                Some("image" | "local_attachment" | "file")
            )
        })
    })
}

fn has_quotes(cfg: &Value) -> bool {
    cfg["quotes"]
        .as_array()
        .is_some_and(|quotes| !quotes.is_empty())
}

const ALLOWED_RUN_CONFIG_KEYS: &[&str] = &[
    "agentConfigId",
    "agentRoleId",
    "agentRoleRevision",
    "modeId",
    "modelId",
    "configOptionValues",
    "mcpServerIds",
    "memory",
];

fn validate_quote_values(quotes: &[Value]) -> PortResult<()> {
    if quotes.len() > 8 {
        return Err(invalid());
    }
    let mut bytes_left = 8_192usize;
    for (idx, quote) in quotes.iter().enumerate() {
        let Some(obj) = quote.as_object() else {
            return Err(invalid());
        };
        let Some(qid) = obj.get("id").and_then(Value::as_str) else {
            return Err(invalid());
        };
        let Some(qtext) = obj.get("text").and_then(Value::as_str) else {
            return Err(invalid());
        };
        if qid.trim().is_empty()
            || qid.len() > 256
            || qid.trim() != qid
            || qtext.trim().is_empty()
            || quotes
                .iter()
                .take(idx)
                .any(|prev| prev.get("id").and_then(Value::as_str) == Some(qid))
        {
            return Err(invalid());
        }
        bytes_left = bytes_left.checked_sub(qtext.len()).ok_or_else(invalid)?;
    }
    Ok(())
}

fn validate_block_values(blocks: &[Value]) -> PortResult<()> {
    if blocks.len() > 64 {
        return Err(invalid());
    }
    for block in blocks {
        let Some(obj) = block.as_object() else {
            return Err(invalid());
        };
        if obj
            .get("type")
            .and_then(Value::as_str)
            .is_none_or(|t| t.trim().is_empty() || t.len() > 256)
        {
            return Err(invalid());
        }
    }
    Ok(())
}

fn draft_version(
    cid: &str,
    input_id: &str,
    task: &str,
    cfg: &Value,
    paused: bool,
    editing_started_at: Option<u64>,
) -> PortResult<String> {
    let canonical = serde_json::to_vec(&json!([
        cid,
        input_id,
        task,
        cfg,
        paused,
        editing_started_at
    ]))
    .map_err(failure)?;
    Ok(hex::encode(Sha256::digest(&canonical)))
}

fn is_hex64_lower(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Applies full editable composer content onto the existing `acpSessionConfig`
/// while preserving any omitted fields verbatim.
fn updated_config_for_save(existing: &Value, content: &LocalDraftSaveContent) -> PortResult<Value> {
    let mut cfg = existing.as_object().cloned().unwrap_or_default();
    let text = content.text.as_str();
    cfg.insert("prompt".to_owned(), json!(text));

    if let Some(quotes) = &content.quotes {
        validate_quote_values(quotes)?;
        if quotes.is_empty() {
            cfg.remove("quotes");
        } else {
            cfg.insert("quotes".to_owned(), Value::Array(quotes.clone()));
        }
    }

    if let Some(blocks) = &content.input_blocks {
        validate_block_values(blocks)?;
        let mut next_blocks = blocks.clone();
        let has_text_block = next_blocks
            .iter()
            .any(|b| b.get("type").and_then(Value::as_str) == Some("text"));
        if !has_text_block && !text.trim().is_empty() {
            next_blocks.insert(0, json!({ "type": "text", "text": text }));
        }
        if next_blocks.is_empty() {
            cfg.remove("inputBlocks");
        } else {
            cfg.insert("inputBlocks".to_owned(), Value::Array(next_blocks));
        }
    } else if let Some(existing_blocks) = cfg.get("inputBlocks").and_then(Value::as_array) {
        let mut next_blocks = existing_blocks.clone();
        let text_idx = next_blocks
            .iter()
            .position(|block| block.get("type").and_then(Value::as_str) == Some("text"));
        match (text_idx, !text.trim().is_empty()) {
            (Some(idx), true) => {
                if let Some(obj) = next_blocks.get_mut(idx).and_then(Value::as_object_mut) {
                    let unchanged = obj.get("text").and_then(Value::as_str) == Some(text);
                    if !unchanged {
                        obj.insert("text".to_owned(), json!(text));
                        if let Some(spans) = obj.get("spans").and_then(Value::as_array) {
                            let max_u16 = text.encode_utf16().count() as u64;
                            let kept: Vec<Value> = spans
                                .iter()
                                .filter(|s| {
                                    s.get("end")
                                        .and_then(Value::as_u64)
                                        .is_none_or(|e| e <= max_u16)
                                })
                                .cloned()
                                .collect();
                            if kept.is_empty() {
                                obj.remove("spans");
                            } else {
                                obj.insert("spans".to_owned(), Value::Array(kept));
                            }
                        }
                    }
                }
            }
            (Some(idx), false) => {
                let text_count = next_blocks
                    .iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                    .count();
                if text_count == 1 {
                    next_blocks.remove(idx);
                }
            }
            (None, true) => {
                next_blocks.insert(0, json!({ "type": "text", "text": text }));
            }
            (None, false) => {}
        }
        cfg.insert("inputBlocks".to_owned(), Value::Array(next_blocks));
    }

    if let Some(run_config) = &content.run_config {
        let Some(overrides) = run_config.as_object() else {
            return Err(invalid());
        };
        for (key, value) in overrides {
            if !ALLOWED_RUN_CONFIG_KEYS.contains(&key.as_str()) {
                return Err(invalid());
            }
            if key == "agentRoleId" && value.is_null() {
                cfg.insert(key.clone(), Value::Null);
                cfg.remove("agentRoleRevision");
                cfg.remove("agentRoleSnapshot");
            } else if value.is_null() {
                cfg.remove(key);
            } else {
                cfg.insert(key.clone(), value.clone());
            }
        }
    }

    Ok(Value::Object(cfg))
}

fn ensure_active_lease(
    row: &LoroMap,
    is_editing: bool,
    edit_token: &str,
    expected_started_at: u64,
    now_ms: u64,
) -> PortResult<()> {
    if !is_editing || field(row, "editingToken").as_str() != Some(edit_token) {
        return Err(conflict("draft edit lock lost"));
    }
    let Some(started_at) = parse_u64_json(&field(row, "editingStartedAt")) else {
        return Err(conflict("draft edit lock lost"));
    };
    if started_at != expected_started_at {
        return Err(conflict("draft edit lock superseded"));
    }
    if now_ms > 0 && now_ms.saturating_sub(started_at) >= EDITING_LEASE_MS {
        return Err(conflict("draft edit lease expired"));
    }
    Ok(())
}

fn clear_edit_lock(row: &LoroMap) -> PortResult<()> {
    row.insert("isEditing", false).map_err(failure)?;
    if !field(row, "editingStartedAt").is_null() {
        row.delete("editingStartedAt").map_err(failure)?;
    }
    if !field(row, "editingToken").is_null() {
        row.delete("editingToken").map_err(failure)?;
    }
    Ok(())
}

/// Applies CAS-protected `editStart`, `editSave`, or `editCancel` on one local
/// human draft under the session document lock.
pub(crate) fn edit(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    sid: &str,
    uid: &str,
    id: &str,
    op: LocalQueueEditOp<'_>,
) -> PortResult<Value> {
    if uid.trim().is_empty() || id.trim().is_empty() || id.len() > 256 {
        return Err(invalid());
    }
    let cid = match op {
        LocalQueueEditOp::Start { cid, .. }
        | LocalQueueEditOp::Renew { cid, .. }
        | LocalQueueEditOp::Save { cid, .. }
        | LocalQueueEditOp::Cancel { cid, .. } => cid,
    };
    if cid.trim().is_empty() || cid.len() > 256 {
        return Err(invalid());
    }

    let lock = hub.session_doc_lock(ws, sid);
    let _guard = lock.lock();
    let (room, doc) = load_session_doc(hub, ws, sid)?;
    let queue = doc.get_movable_list("mq");
    let before_vv = doc.oplog_vv();

    let Some((_, row)) = (0..queue.len()).find_map(|idx| {
        let row = row_at(&queue, idx)?;
        (field(&row, "userTurnId") == id).then_some((idx, row))
    }) else {
        return Err(not_found("draft missing"));
    };
    require_owner(&row, uid)?;
    if row.id().to_string() != cid {
        return Err(not_found("draft container mismatch"));
    }
    let receipt = field(&doc.get_map("humanInputReceipts"), id);
    if !receipt.is_null() && receipt["userId"] != uid {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "input owner changed",
        ));
    }

    let (admitted, _, finished) = super::roost_find_queued_turn_status(hub, ws, sid, id)?;
    if admitted || finished {
        return Err(not_found("draft already promoted"));
    }

    let current_task_val = field(&row, "task");
    let current_task = current_task_val.as_str().ok_or_else(invalid)?;
    let current_cfg = field(&row, "acpSessionConfig");
    let paused = field(&row, "paused") == true;
    let is_editing = field(&row, "isEditing") == true;
    let has_attachments = has_media_blocks(&current_cfg);
    let current_has_quotes = has_quotes(&current_cfg);

    match op {
        LocalQueueEditOp::Start {
            edit_token,
            allow_replay,
            now_ms,
            ..
        } => {
            if edit_token.trim().is_empty() || edit_token.len() > 256 {
                return Err(invalid());
            }
            if current_task.len() > MAX_EDIT_TEXT_BYTES {
                return Err(invalid());
            }
            if is_editing {
                let started_at = parse_u64_json(&field(&row, "editingStartedAt"));
                let lease_expired = started_at.is_some_and(|started| {
                    now_ms > 0 && now_ms.saturating_sub(started) >= EDITING_LEASE_MS
                });
                if !lease_expired {
                    if allow_replay
                        && let Some(active_started) = started_at
                        && field(&row, "editingToken").as_str() == Some(edit_token)
                    {
                        let version = draft_version(
                            cid,
                            id,
                            current_task,
                            &current_cfg,
                            paused,
                            Some(active_started),
                        )?;
                        return Ok(json!({
                            "queueItemId": cid,
                            "inputId": id,
                            "text": current_task,
                            "paused": paused,
                            "editing": true,
                            "editingStartedAt": active_started,
                            "editToken": edit_token,
                            "version": version,
                            "hasAttachments": has_attachments,
                            "hasQuotes": current_has_quotes,
                            "replayed": true,
                        }));
                    }
                    return Err(conflict("draft already editing"));
                }
            }
            let version = draft_version(cid, id, current_task, &current_cfg, paused, Some(now_ms))?;
            let started_i64 = i64::try_from(now_ms).map_err(|_| invalid())?;
            row.insert("isEditing", true).map_err(failure)?;
            row.insert("editingStartedAt", started_i64)
                .map_err(failure)?;
            row.insert("editingToken", edit_token).map_err(failure)?;
            commit_session_doc_delta(hub, ws, &room, &doc, &before_vv)?;
            Ok(json!({
                "queueItemId": cid,
                "inputId": id,
                "text": current_task,
                "paused": paused,
                "editing": true,
                "editingStartedAt": now_ms,
                "editToken": edit_token,
                "version": version,
                "hasAttachments": has_attachments,
                "hasQuotes": current_has_quotes,
            }))
        }
        LocalQueueEditOp::Renew {
            edit_token,
            expected_started_at,
            now_ms,
            ..
        } => {
            if edit_token.trim().is_empty() || edit_token.len() > 256 {
                return Err(invalid());
            }
            ensure_active_lease(&row, is_editing, edit_token, expected_started_at, now_ms)?;
            let renewed_at = now_ms.max(expected_started_at);
            let renewed_i64 = i64::try_from(renewed_at).map_err(|_| invalid())?;
            let version = draft_version(
                cid,
                id,
                current_task,
                &current_cfg,
                paused,
                Some(renewed_at),
            )?;
            row.insert("editingStartedAt", renewed_i64)
                .map_err(failure)?;
            commit_session_doc_delta(hub, ws, &room, &doc, &before_vv)?;
            Ok(json!({
                "queueItemId": cid,
                "inputId": id,
                "paused": paused,
                "editing": true,
                "editingStartedAt": renewed_at,
                "editToken": edit_token,
                "version": version,
                "hasAttachments": has_attachments,
                "hasQuotes": current_has_quotes,
            }))
        }
        LocalQueueEditOp::Save {
            edit_token,
            expected_started_at,
            expected_version,
            content,
            now_ms,
            ..
        } => {
            let text = content.text.as_str();
            if edit_token.trim().is_empty()
                || edit_token.len() > 256
                || !is_hex64_lower(expected_version)
                || text.len() > MAX_EDIT_TEXT_BYTES
            {
                return Err(invalid());
            }
            ensure_active_lease(&row, is_editing, edit_token, expected_started_at, now_ms)?;
            let actual_version = draft_version(
                cid,
                id,
                current_task,
                &current_cfg,
                paused,
                Some(expected_started_at),
            )?;
            if actual_version != expected_version {
                return Err(conflict("draft version mismatch"));
            }
            let next_cfg = updated_config_for_save(&current_cfg, content)?;
            let next_has_attachments = has_media_blocks(&next_cfg);
            let next_has_quotes = has_quotes(&next_cfg);
            if text.trim().is_empty() && !next_has_attachments && !next_has_quotes {
                return Err(invalid());
            }
            let next_version = draft_version(cid, id, text, &next_cfg, paused, None)?;
            row.insert("task", text).map_err(failure)?;
            row.insert("acpSessionConfig", json_to_loro_value(&next_cfg))
                .map_err(failure)?;
            clear_edit_lock(&row)?;
            commit_session_doc_delta(hub, ws, &room, &doc, &before_vv)?;
            let mut reply = json!({
                "queueItemId": cid,
                "inputId": id,
                "text": text,
                "paused": paused,
                "editing": false,
                "version": next_version,
                "hasAttachments": next_has_attachments,
                "hasQuotes": next_has_quotes,
            });
            if let Some(op_id) = &content.operation_id
                && let Some(obj) = reply.as_object_mut()
            {
                obj.insert("operationId".to_owned(), Value::String(op_id.clone()));
            }
            Ok(reply)
        }
        LocalQueueEditOp::Cancel {
            edit_token,
            expected_started_at,
            now_ms,
            ..
        } => {
            if edit_token.trim().is_empty() || edit_token.len() > 256 {
                return Err(invalid());
            }
            ensure_active_lease(&row, is_editing, edit_token, expected_started_at, now_ms)?;
            let version = draft_version(cid, id, current_task, &current_cfg, paused, None)?;
            clear_edit_lock(&row)?;
            commit_session_doc_delta(hub, ws, &room, &doc, &before_vv)?;
            Ok(json!({
                "queueItemId": cid,
                "inputId": id,
                "paused": paused,
                "editing": false,
                "version": version,
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_loro::meta_io::write_session_meta_entry;
    use lody_ports::{DataPlaneSyncPort as _, MachineId};
    use std::collections::BTreeMap;

    fn text_save(text: &str) -> LocalDraftSaveContent {
        LocalDraftSaveContent {
            text: text.to_owned(),
            ..LocalDraftSaveContent::default()
        }
    }

    #[test]
    fn edit_start_save_cancel_enforce_cas_lease_and_preserve_attachments() {
        let hub = LoroEngineHub::in_memory(MachineId("m".into()));
        let ws = WorkspaceId("lw_local".into());
        let sid = "session-edit";
        write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).unwrap();

        let item = json!({
            "userTurnId": "u-1",
            "userId": "local:u",
            "task": "original",
            "paused": true,
            "acpSessionConfig": {
                "prompt": "original",
                "modelId": "chosen",
                "inputBlocks": [
                    { "type": "text", "text": "original" },
                    { "type": "image", "localImageId": "img-1", "transport": "local" }
                ]
            }
        });
        assert_eq!(
            hub.local_roost_queue_op(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueOp::Enqueue {
                    item: &item,
                    first: false
                }
            )
            .unwrap(),
            LocalQueueState::Changed
        );
        let page = hub
            .local_roost_queue_page(&ws, sid, "local:u", None)
            .unwrap();
        let cid = page["items"][0]["queueItemId"].as_str().unwrap().to_owned();

        // Wrong owner rejected.
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:other",
                "u-1",
                LocalQueueEditOp::Start {
                    cid: &cid,
                    edit_token: "tok-x",
                    allow_replay: false,
                    now_ms: 1_000
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Forbidden
        );

        // Start acquires lock and does not expose acpSessionConfig.
        let started = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Start {
                    cid: &cid,
                    edit_token: "tok-1",
                    allow_replay: true,
                    now_ms: 1_000,
                },
            )
            .unwrap();
        assert_eq!(started["editing"], true);
        assert_eq!(started["paused"], true);
        assert_eq!(started["hasAttachments"], true);
        assert!(started.get("acpSessionConfig").is_none());
        let ver1 = started["version"].as_str().unwrap().to_owned();

        // Retry with same requestId-derived token replays lock without self-locking.
        let replayed = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Start {
                    cid: &cid,
                    edit_token: "tok-1",
                    allow_replay: true,
                    now_ms: 1_001,
                },
            )
            .unwrap();
        assert_eq!(replayed["replayed"], true);
        assert_eq!(replayed["editingStartedAt"], 1_000);

        // Second start with different token while lease is active fails closed.
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Start {
                    cid: &cid,
                    edit_token: "tok-2",
                    allow_replay: true,
                    now_ms: 1_000 + EDITING_LEASE_MS - 1,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        // Expired lease rejects save/cancel even with matching tok-1.
        let late_content = text_save("late");
        let updated_content = text_save("updated");
        let overwrite_content = text_save("overwrite-legacy");
        let empty_content = text_save("");
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Save {
                    cid: &cid,
                    edit_token: "tok-1",
                    expected_started_at: 1_000,
                    expected_version: &ver1,
                    content: &late_content,
                    now_ms: 1_000 + EDITING_LEASE_MS,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        // Wrong token and wrong version fail closed on save/cancel.
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Save {
                    cid: &cid,
                    edit_token: "wrong-tok",
                    expected_started_at: 1_000,
                    expected_version: &ver1,
                    content: &updated_content,
                    now_ms: 1_001,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Save {
                    cid: &cid,
                    edit_token: "tok-1",
                    expected_started_at: 1_000,
                    expected_version: &"0".repeat(64),
                    content: &updated_content,
                    now_ms: 1_001,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        // Legacy client taking over by bumping editingStartedAt while leaving editingToken
        // blocks tok-1 save/cancel immediately.
        {
            let (room, doc) = load_session_doc(&hub, &ws, sid).unwrap();
            let before = doc.oplog_vv();
            let mq = doc.get_movable_list("mq");
            row_at(&mq, 0)
                .unwrap()
                .insert("editingStartedAt", 2_000i64)
                .unwrap();
            commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
        }
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Save {
                    cid: &cid,
                    edit_token: "tok-1",
                    expected_started_at: 1_000,
                    expected_version: &ver1,
                    content: &overwrite_content,
                    now_ms: 2_001,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        // Lease takeover after EDITING_LEASE_MS invalidates tok-1.
        let reclaimed = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Start {
                    cid: &cid,
                    edit_token: "tok-2",
                    allow_replay: false,
                    now_ms: 2_000 + EDITING_LEASE_MS,
                },
            )
            .unwrap();
        let ver2 = reclaimed["version"].as_str().unwrap().to_owned();
        let reclaimed_started = reclaimed["editingStartedAt"].as_u64().unwrap();
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Cancel {
                    cid: &cid,
                    edit_token: "tok-1",
                    expected_started_at: 1_000,
                    now_ms: reclaimed_started + 1,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        // Renew extends the lease and rotates the version without losing attachments.
        let renewed = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Renew {
                    cid: &cid,
                    edit_token: "tok-2",
                    expected_started_at: reclaimed_started,
                    now_ms: reclaimed_started + 60_000,
                },
            )
            .unwrap();
        assert_eq!(renewed["editing"], true);
        let renewed_started = renewed["editingStartedAt"].as_u64().unwrap();
        let ver2_renewed = renewed["version"].as_str().unwrap().to_owned();
        assert_eq!(renewed_started, reclaimed_started + 60_000);
        assert_ne!(ver2_renewed, ver2);

        // Empty text allowed because draft retains an image block; config/media preserved.
        let saved = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Save {
                    cid: &cid,
                    edit_token: "tok-2",
                    expected_started_at: renewed_started,
                    expected_version: &ver2_renewed,
                    content: &empty_content,
                    now_ms: renewed_started + 1,
                },
            )
            .unwrap();
        assert_eq!(saved["editing"], false);
        assert_eq!(saved["paused"], true);
        let (_, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let mq = doc.get_movable_list("mq");
        let row = row_at(&mq, 0).unwrap();
        assert_eq!(field(&row, "task"), "");
        assert!(field(&row, "editingToken").is_null());
        assert!(field(&row, "editingStartedAt").is_null());
        let cfg = field(&row, "acpSessionConfig");
        assert_eq!(cfg["modelId"], "chosen");
        assert_eq!(cfg["inputBlocks"].as_array().unwrap().len(), 1);
        assert_eq!(cfg["inputBlocks"][0]["type"], "image");

        // Replaying cancel when unlocked fails closed (no pseudo-idempotency).
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "u-1",
                LocalQueueEditOp::Cancel {
                    cid: &cid,
                    edit_token: "tok-2",
                    expected_started_at: renewed_started,
                    now_ms: renewed_started + 2,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );
    }

    #[test]
    fn edit_preserves_spans_quotes_refs_and_enforces_run_config_allowlist() {
        let hub = LoroEngineHub::in_memory(MachineId("m".into()));
        let ws = WorkspaceId("lw_local".into());
        let sid = "session-edit-2";
        write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).unwrap();
        let (room, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let before = doc.oplog_vv();
        let mq = doc.get_movable_list("mq");
        let r1 = mq.push_container(LoroMap::new()).unwrap();
        r1.insert("userTurnId", "plain").unwrap();
        r1.insert("userId", "local:u").unwrap();
        r1.insert("task", "hello").unwrap();
        let r2 = mq.push_container(LoroMap::new()).unwrap();
        r2.insert("userTurnId", "legacy").unwrap();
        r2.insert("userId", "local:u").unwrap();
        r2.insert("task", "locked").unwrap();
        r2.insert("isEditing", true).unwrap();
        let r3 = mq.push_container(LoroMap::new()).unwrap();
        r3.insert("userTurnId", "spans").unwrap();
        r3.insert("userId", "local:u").unwrap();
        r3.insert("task", "quoted").unwrap();
        r3.insert(
            "acpSessionConfig",
            json_to_loro_value(&json!({
                "prompt": "quoted",
                "inputBlocks": [
                    { "type": "text", "text": "quoted", "spans": [{ "kind": "message_quote", "quoteVersion": 1 }] }
                ]
            })),
        )
        .unwrap();
        let r4 = mq.push_container(LoroMap::new()).unwrap();
        r4.insert("userTurnId", "ordered").unwrap();
        r4.insert("userId", "local:u").unwrap();
        r4.insert("task", "after").unwrap();
        r4.insert(
            "acpSessionConfig",
            json_to_loro_value(&json!({
                "prompt": "after",
                "inputBlocks": [
                    { "type": "image", "localImageId": "img-1" },
                    { "type": "text", "text": "after" }
                ]
            })),
        )
        .unwrap();
        let r5 = mq.push_container(LoroMap::new()).unwrap();
        r5.insert("userTurnId", "ref").unwrap();
        r5.insert("userId", "local:u").unwrap();
        r5.insert("task", "comment").unwrap();
        r5.insert(
            "acpSessionConfig",
            json_to_loro_value(&json!({
                "prompt": "comment",
                "inputBlocks": [
                    { "type": "comment_reference", "id": "c-1" }
                ]
            })),
        )
        .unwrap();
        commit_session_doc_delta(&hub, &ws, &room, &doc, &before).unwrap();
        let (cid1, cid2, cid3, cid4, cid5) = (
            r1.id().to_string(),
            r2.id().to_string(),
            r3.id().to_string(),
            r4.id().to_string(),
            r5.id().to_string(),
        );

        // Structured spans and comment reference blocks are now editable without downgrade.
        let span_started = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "spans",
                LocalQueueEditOp::Start {
                    cid: &cid3,
                    edit_token: "tok-s",
                    allow_replay: false,
                    now_ms: 100,
                },
            )
            .unwrap();
        let forged_cfg = LocalDraftSaveContent {
            text: "quoted!".to_owned(),
            run_config: Some(json!({ "agentRoleSnapshot": { "evil": true } })),
            ..LocalDraftSaveContent::default()
        };
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "spans",
                LocalQueueEditOp::Save {
                    cid: &cid3,
                    edit_token: "tok-s",
                    expected_started_at: 100,
                    expected_version: span_started["version"].as_str().unwrap(),
                    content: &forged_cfg,
                    now_ms: 101,
                },
            )
            .unwrap_err()
            .kind,
            PortErrorKind::InvalidInput
        );
        let span_save = LocalDraftSaveContent {
            text: "quoted-updated".to_owned(),
            quotes: Some(vec![json!({ "id": "q-1", "text": "snippet" })]),
            run_config: Some(json!({ "modelId": "m-next", "agentRoleRevision": 3 })),
            operation_id: Some("op-save-1".to_owned()),
            input_blocks: None,
        };
        let span_saved = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "spans",
                LocalQueueEditOp::Save {
                    cid: &cid3,
                    edit_token: "tok-s",
                    expected_started_at: 100,
                    expected_version: span_started["version"].as_str().unwrap(),
                    content: &span_save,
                    now_ms: 102,
                },
            )
            .unwrap();
        assert_eq!(span_saved["operationId"], "op-save-1");
        assert_eq!(span_saved["hasQuotes"], true);
        let (_, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let span_cfg = field(
            &row_at(&doc.get_movable_list("mq"), 2).unwrap(),
            "acpSessionConfig",
        );
        assert_eq!(span_cfg["modelId"], "m-next");
        assert_eq!(span_cfg["agentRoleRevision"], 3);
        assert_eq!(
            span_cfg["quotes"],
            json!([{ "id": "q-1", "text": "snippet" }])
        );
        assert_eq!(
            span_cfg["inputBlocks"][0]["spans"],
            json!([{ "kind": "message_quote", "quoteVersion": 1 }])
        );

        let ref_started = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "ref",
                LocalQueueEditOp::Start {
                    cid: &cid5,
                    edit_token: "tok-r",
                    allow_replay: false,
                    now_ms: 100,
                },
            )
            .unwrap();
        let ref_save = text_save("comment-updated");
        hub.local_roost_queue_edit(
            &ws,
            sid,
            "local:u",
            "ref",
            LocalQueueEditOp::Save {
                cid: &cid5,
                edit_token: "tok-r",
                expected_started_at: 100,
                expected_version: ref_started["version"].as_str().unwrap(),
                content: &ref_save,
                now_ms: 101,
            },
        )
        .unwrap();
        let (_, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let ref_cfg = field(
            &row_at(&doc.get_movable_list("mq"), 4).unwrap(),
            "acpSessionConfig",
        );
        assert_eq!(ref_cfg["inputBlocks"][0]["text"], "comment-updated");
        assert_eq!(ref_cfg["inputBlocks"][1]["type"], "comment_reference");

        // Single plain text block after an image updates in place without reordering.
        let ord = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "ordered",
                LocalQueueEditOp::Start {
                    cid: &cid4,
                    edit_token: "tok-o",
                    allow_replay: false,
                    now_ms: 100,
                },
            )
            .unwrap();
        let ord_save = text_save("after-updated");
        hub.local_roost_queue_edit(
            &ws,
            sid,
            "local:u",
            "ordered",
            LocalQueueEditOp::Save {
                cid: &cid4,
                edit_token: "tok-o",
                expected_started_at: 100,
                expected_version: ord["version"].as_str().unwrap(),
                content: &ord_save,
                now_ms: 101,
            },
        )
        .unwrap();
        let (_, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let ord_cfg = field(
            &row_at(&doc.get_movable_list("mq"), 3).unwrap(),
            "acpSessionConfig",
        );
        assert_eq!(ord_cfg["inputBlocks"][0]["type"], "image");
        assert_eq!(ord_cfg["inputBlocks"][1]["text"], "after-updated");

        // Legacy lock without editingStartedAt cannot be reclaimed.
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "legacy",
                LocalQueueEditOp::Start {
                    cid: &cid2,
                    edit_token: "tok-l",
                    allow_replay: false,
                    now_ms: u64::MAX / 2,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::Conflict
        );

        let started = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "plain",
                LocalQueueEditOp::Start {
                    cid: &cid1,
                    edit_token: "tok-p",
                    allow_replay: false,
                    now_ms: 100,
                },
            )
            .unwrap();
        let blank_save = text_save("   ");
        assert_eq!(
            hub.local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "plain",
                LocalQueueEditOp::Save {
                    cid: &cid1,
                    edit_token: "tok-p",
                    expected_started_at: 100,
                    expected_version: started["version"].as_str().unwrap(),
                    content: &blank_save,
                    now_ms: 101,
                }
            )
            .unwrap_err()
            .kind,
            PortErrorKind::InvalidInput
        );
        let cancelled = hub
            .local_roost_queue_edit(
                &ws,
                sid,
                "local:u",
                "plain",
                LocalQueueEditOp::Cancel {
                    cid: &cid1,
                    edit_token: "tok-p",
                    expected_started_at: 100,
                    now_ms: 102,
                },
            )
            .unwrap();
        assert_eq!(cancelled["editing"], false);
        assert!(parse_u64_json(&json!(f64::NAN)).is_none());
    }

    #[test]
    fn enqueue_replay_validates_frozen_config_and_preserves_original_row() {
        let hub = LoroEngineHub::in_memory(MachineId("m".into()));
        let ws = WorkspaceId("lw_local".into());
        let sid = "session-enqueue-replay";
        write_session_meta_entry(&hub, &ws, sid, true, &BTreeMap::new()).unwrap();
        let enqueue = |uid: &str, id: &str, item: &Value, first: bool| {
            hub.local_roost_queue_op(&ws, sid, uid, id, LocalQueueOp::Enqueue { item, first })
        };
        let cfg = |model: &str, img: &str| {
            json!({
                "prompt": "same", "cliType": "claude", "modelId": model,
                "inputBlocks": [
                    { "type": "text", "text": "same" },
                    { "type": "image", "localImageId": img, "transport": "local" }
                ]
            })
        };
        let item = |id: &str, task: &str, cfg: Option<Value>| {
            let mut v = json!({ "userTurnId": id, "userId": "local:u", "task": task });
            if let Some(c) = cfg {
                v["acpSessionConfig"] = c;
            }
            v
        };

        let original_cfg = cfg("m1", "img-1");
        let base = item("u-1", "same", Some(original_cfg.clone()));
        assert_eq!(
            enqueue("local:u", "u-1", &base, false).unwrap(),
            LocalQueueState::Changed
        );
        assert_eq!(
            enqueue("local:other", "u-1", &base, false)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            enqueue("local:u", "u-1", &base, false).unwrap(),
            LocalQueueState::Queued
        );

        for bad in [
            item("u-1", "same", Some(cfg("m2", "img-1"))),
            item("u-1", "same", Some(cfg("m1", "img-2"))),
            item("u-1", "same", None),
        ] {
            assert_eq!(
                enqueue("local:u", "u-1", &bad, true).unwrap_err().kind,
                PortErrorKind::InvalidInput
            );
        }
        let (_, doc) = load_session_doc(&hub, &ws, sid).unwrap();
        let mq = doc.get_movable_list("mq");
        assert_eq!(mq.len(), 1);
        let row = row_at(&mq, 0).unwrap();
        assert_eq!(field(&row, "task"), json!("same"));
        assert_eq!(field(&row, "acpSessionConfig"), original_cfg);

        // Legacy row without cliType: Enqueue rejects mutated model; prompt-only Lookup passes.
        let legacy = item(
            "u-legacy",
            "legacy",
            Some(json!({ "prompt": "legacy", "modelId": "old" })),
        );
        let mutated = item(
            "u-legacy",
            "legacy",
            Some(json!({ "prompt": "legacy", "modelId": "new" })),
        );
        assert_eq!(
            enqueue("local:u", "u-legacy", &legacy, false).unwrap(),
            LocalQueueState::Changed
        );
        assert_eq!(
            enqueue("local:u", "u-legacy", &mutated, false)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
        let prompt_only = json!({ "prompt": "legacy" });
        assert_eq!(
            hub.local_roost_queue_op(
                &ws,
                sid,
                "local:u",
                "u-legacy",
                LocalQueueOp::Lookup {
                    expected: Some(&prompt_only)
                }
            )
            .unwrap(),
            LocalQueueState::Queued
        );
    }
}
