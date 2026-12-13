use super::{
    commit_session_doc_delta, find_history_entry_map, load_session_doc, loro_to_json,
    parse_meta_session_info, read_session_meta_fields, roost_read_stored_entries,
};
use crate::hub::{LoroEngineHub, value_to_wire};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::{ClientRequest, RoomKey, RoomKind, RoostWriteOp, RpcResult};
use serde_json::{Value, json};

pub(super) fn roost_edit_stored_raw_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    roost_turn_id: &str,
    expected_next_seq: u64,
    entry: &Value,
) -> PortResult<u64> {
    let room = RoomKey::new(RoomKind::RoostStream, format!("session-{session_id}"));
    let seed = hub.roost_writer_seed_b64().to_string();
    let ops = vec![RoostWriteOp::Set {
        path: vec!["rawEntry".to_string()],
        value: value_to_wire(entry)?,
    }];
    let res = hub.execute(ClientRequest::RoostEditTurn {
        namespace: workspace_id.0.clone(),
        room,
        writer_seed_b64: seed,
        turn_id_hex: roost_turn_id.to_string(),
        expected_next_seq,
        ops,
        writer: None,
    })?;
    Ok(match res {
        RpcResult::RoostTurn { next_seq, .. } => next_seq,
        _ => expected_next_seq,
    })
}

/// Conditionally applies a late user-turn status repair when current Meta ownership/fences and
/// the stored row still satisfy `request` at the storage write point.
///
/// Cross-room boundary: Meta (`Meta`) and Doc (`session-<sid>`) / Roost live in separate rooms
/// without a single cross-room transaction, so Meta ownership and exclusions are rechecked right
/// before loading and committing Doc (under `session_doc_lock`) or updating Roost.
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
    let is_roost = meta.history_backend.as_deref() == Some("roost");
    if is_roost {
        let stored = roost_read_stored_entries(hub, workspace_id, session_id)?;
        let Some(mut found) = stored
            .into_iter()
            .rev()
            .find(|s| s.entry.get("id").and_then(Value::as_str) == Some(request.turn_id.as_str()))
        else {
            return Ok(lody_ports::LoroUserTurnRepairOutcome {
                applied: false,
                is_roost: true,
            });
        };
        if found.sealed
            || found.roost_turn_id.is_empty()
            || !lody_ports::is_user_turn_repair_candidate_entry(&found.entry, request)
        {
            return Ok(lody_ports::LoroUserTurnRepairOutcome {
                applied: false,
                is_roost: true,
            });
        }
        if let Some(obj) = found.entry.as_object_mut() {
            obj.insert("status".to_string(), json!(request.target_status));
            if request.mark_read {
                obj.insert("read".to_string(), json!(true));
            }
        }
        let target_turn_id_hex = found.roost_turn_id.clone();
        let expected_seq = found.next_seq;
        match roost_edit_stored_raw_entry(
            hub,
            workspace_id,
            session_id,
            &target_turn_id_hex,
            expected_seq,
            &found.entry,
        ) {
            Ok(_) => {
                return Ok(lody_ports::LoroUserTurnRepairOutcome {
                    applied: true,
                    is_roost: true,
                });
            }
            Err(err) => {
                if err.kind == PortErrorKind::Conflict {
                    return Ok(lody_ports::LoroUserTurnRepairOutcome {
                        applied: false,
                        is_roost: true,
                    });
                }
                if let Ok(latest) = roost_read_stored_entries(hub, workspace_id, session_id) {
                    let still_same_editable = latest
                        .into_iter()
                        .rev()
                        .find(|s| {
                            s.entry.get("id").and_then(Value::as_str)
                                == Some(request.turn_id.as_str())
                        })
                        .is_some_and(|s| {
                            !s.sealed
                                && s.roost_turn_id == target_turn_id_hex
                                && s.next_seq == expected_seq
                                && lody_ports::is_user_turn_repair_candidate_entry(
                                    &s.entry, request,
                                )
                        });
                    if !still_same_editable {
                        return Ok(lody_ports::LoroUserTurnRepairOutcome {
                            applied: false,
                            is_roost: true,
                        });
                    }
                }
                return Err(err);
            }
        }
    }

    let (room, doc) = load_session_doc(hub, workspace_id, session_id)?;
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
