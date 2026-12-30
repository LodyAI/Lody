//! The local human queue shares the Session lock, row identity and control
//! receipts used by promotion. Only scalar fields leave the queue reader.
use super::{
    commit_session_doc_delta, json_to_loro_value, load_session_doc, loro_to_json,
    write::enqueue_mq_item,
};
use crate::hub::LoroEngineHub;
use lody_ports::{
    PortError, PortErrorKind, PortResult, WorkspaceId,
    data_plane::{LocalQueueOp, LocalQueueState},
};
use loro::{ContainerTrait, LoroMap, LoroMovableList, ValueOrContainer};
use loro_repo_engine::RoomKey;
use serde_json::{Value, json};

const PAGE_ROWS: usize = 16;
const PREVIEW_BYTES: usize = 256;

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
                    if field(&row, "task") != original["prompt"] {
                        return Err(invalid());
                    }
                    if original.get("cliType").is_some()
                        && field(&row, "acpSessionConfig") != *original
                    {
                        return Err(invalid());
                    }
                }
                return Ok(Queued);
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
                if field(&row, "task") != item["task"] {
                    return Err(invalid());
                }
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
                // Stop retains the original receipt. Reactivating that ID would
                // make a late RPC for the old draft eligible for dispatch.
                if field(&row, "paused") == true {
                    if resumed_id == id
                        || resumed_id.trim().is_empty()
                        || resumed_id.len() > 256
                        || !field(&receipts, resumed_id).is_null()
                    {
                        return Err(invalid());
                    }
                    row.insert("userTurnId", resumed_id).map_err(failure)?;
                    // The previous queue promotion may already have a terminal
                    // receipt. Give a resumed legacy row the fresh default key.
                    if !field(&row, "operationId").is_null() {
                        row.delete("operationId").map_err(failure)?;
                    }
                    row.insert("timestamp", timestamp).map_err(failure)?;
                    row.insert("paused", false).map_err(failure)?;
                    receipts
                        .insert(resumed_id, json_to_loro_value(&json!({"userId":uid})))
                        .map_err(failure)?;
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
