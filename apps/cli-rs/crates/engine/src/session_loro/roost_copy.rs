use super::{canonical_roost_room, roost_read_query};
use crate::hub::LoroEngineHub;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::ClientRequest;
use loro_repo_types::RoostQuery;
use serde_json::Value;
use std::collections::BTreeMap;

const EVENTS_PER_PAGE: usize = 256;

/// Copies the chat history written after `after` from one workspace to another and returns where
/// to go on next time. The copies count as edits made here, so the engine uploads them.
pub(crate) fn roost_copy_history(
    hub: &LoroEngineHub,
    source: &WorkspaceId,
    target: &WorkspaceId,
    session_id: &str,
    after: u64,
) -> PortResult<u64> {
    let room = canonical_roost_room(source, session_id)?;
    let target_room = canonical_roost_room(target, session_id)?;
    let mut cursor = after;
    loop {
        let query = RoostQuery::Events {
            after: cursor.to_string(),
            limit: EVENTS_PER_PAGE,
        };
        let Some(page) = roost_read_query(hub, source, &room, query)? else {
            return Ok(cursor);
        };
        let events = page["events"].as_array().ok_or_else(unreadable)?;
        let Some(last) = events.last() else {
            return Ok(cursor);
        };
        let next = number(&last["cursor"])?;

        let mut updates_b64 = Vec::new();
        for (turn_id, (first, last)) in changed_updates(events)? {
            let query = RoostQuery::ExportUpdates {
                turn_id: turn_id.to_string(),
                from: first.to_string(),
                limit: (last - first + 1) as usize,
            };
            let batch = roost_read_query(hub, source, &room, query)?.ok_or_else(unreadable)?;
            updates_b64.push(batch["batch_b64"].as_str().ok_or_else(unreadable)?.into());
        }
        if !updates_b64.is_empty() {
            hub.ensure_room(target, &target_room, BTreeMap::new())?;
            drop(hub.execute(ClientRequest::ImportRoomState {
                namespace: target.0.clone(),
                room: target_room.clone(),
                snapshot_b64: None,
                updates_b64,
                enqueue_outbox: true,
                writer: None,
            })?);
        }
        cursor = next;
    }
}

/// The first and last changed update of each turn.
fn changed_updates(events: &[Value]) -> PortResult<BTreeMap<&str, (u64, u64)>> {
    let mut turns = BTreeMap::new();
    for change in events.iter().map(|event| &event["change"]) {
        if change["kind"] != "changed" {
            continue;
        }
        let turn_id = change["turn_id"].as_str().ok_or_else(unreadable)?;
        let seq = number(&change["seq"])?;
        let (first, last) = turns.entry(turn_id).or_insert((seq, seq));
        *first = seq.min(*first);
        *last = seq.max(*last);
    }
    Ok(turns)
}

fn number(value: &Value) -> PortResult<u64> {
    value
        .as_str()
        .and_then(|text| text.parse().ok())
        .ok_or_else(unreadable)
}

fn unreadable() -> PortError {
    PortError::new(PortErrorKind::Internal, "chat history cannot be read")
}
