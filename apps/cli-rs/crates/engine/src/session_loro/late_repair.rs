use super::{
    commit_session_doc_delta, find_history_entry_map, load_session_doc, loro_to_json,
    parse_meta_session_info, read_session_meta_fields, roost,
};
use crate::hub::LoroEngineHub;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use serde_json::{Map, Value, json};

pub(super) fn apply_user_turn_repair_fields(
    obj: &mut Map<String, Value>,
    request: &lody_ports::LoroUserTurnStatusRepair,
) {
    obj.insert("status".to_string(), json!(request.target_status));
    if request.mark_read {
        obj.insert("read".to_string(), json!(true));
    }
}

/// Conditionally applies a late user-turn status repair when current Meta ownership/fences and
/// the stored row still satisfy `request` at the storage write point.
///
/// Cross-room boundary: Meta (`Meta`) and Doc (`session-<sid>`) / Roost (`{ws}:sh:{sid}` or
/// legacy `session-<sid>`) live in separate rooms without a single cross-room transaction, so Meta
/// ownership and exclusions are rechecked right before loading and committing Doc or conditionally
/// updating an unsealed locally-owned Roost primary turn at its physical `(turn_id, next_seq)`.
pub(crate) fn repair_user_turn_status_if_matches(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    let Some(fields) = read_session_meta_fields(hub, workspace_id, session_id)? else {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    };
    let meta = parse_meta_session_info(session_id, &fields);
    if meta.machine_id != request.expected_machine_id
        || meta.is_archived
        || meta.is_deleted
        || meta.processing_user_msg_id.as_deref() == Some(request.turn_id.as_str())
        || lody_ports::is_meta_map_excluding_turn(&fields, &workspace_id.0, &request.turn_id)
    {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    }
    // A reserved row can arrive before its revision or after the owner
    // has moved on. Both history backends keep the head in the Session Doc.
    let (room, doc) = load_session_doc(hub, workspace_id, session_id)?;
    if super::input_queue::reserved(&doc, &request.turn_id) {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    }
    if meta.history_backend.as_deref() == Some("roost") {
        return roost::repair_roost_user_turn_status_if_matches(
            hub,
            workspace_id,
            session_id,
            request,
        );
    }

    let before_vv = doc.oplog_vv();
    let history = doc.get_list("history");
    let Some(map) = find_history_entry_map(&history, &request.turn_id) else {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    };
    let current = loro_to_json(&map.get_deep_value());
    if !lody_ports::is_user_turn_repair_candidate_entry(&current, request) {
        return Ok(lody_ports::LoroUserTurnRepairOutcome::default());
    }
    map.insert("status", request.target_status.as_str())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    if request.mark_read {
        map.insert("read", true)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    }
    commit_session_doc_delta(hub, workspace_id, &room, &doc, &before_vv)?;
    Ok(lody_ports::LoroUserTurnRepairOutcome {
        applied: true,
        is_roost: false,
    })
}
