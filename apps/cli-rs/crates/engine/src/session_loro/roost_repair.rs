use super::*;
use crate::session_loro::late_repair;

pub(super) fn build_primary_inplace_edit_ops(
    found: &ProjectedRoostEntry,
    entry: &Value,
) -> PortResult<Vec<RoostBatchWriteOp>> {
    if found.uses_lody_envelope {
        Ok(vec![RoostBatchWriteOp::Set {
            path: vec![RoostPathSegment::Key("content".to_string())],
            value_json: serde_json::to_string(entry)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        }])
    } else if found.uses_raw_entry {
        Ok(vec![RoostBatchWriteOp::Set {
            path: vec![RoostPathSegment::Key("rawEntry".to_string())],
            value_json: serde_json::to_string(entry)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        }])
    } else {
        build_direct_object_edit_ops(&found.primary_entry, entry)
    }
}

fn lookup_projected_roost_entry_for_room(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    business_id: &str,
) -> PortResult<Option<ProjectedRoostEntry>> {
    match roost_index::ensure_roost_index_caught_up(hub, workspace_id, room)? {
        roost_index::IndexCatchupOutcome::Ready { .. } => {
            Ok(
                roost_index::lookup_indexed_business(hub, workspace_id, room, business_id)?
                    .existing,
            )
        }
        roost_index::IndexCatchupOutcome::UseFullProjection => {
            let projection = read_room_projection(hub, workspace_id, room)?;
            Ok(projection
                .visible
                .into_iter()
                .rev()
                .find(|p| entry_business_id(&p.entry) == Some(business_id)))
        }
    }
}

fn can_repair_primary_in_place(
    found: &ProjectedRoostEntry,
    local_owner_hex: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
) -> bool {
    !found.sealed
        && found.owner_hex == local_owner_hex
        && found.latest_state.is_none()
        && !found.roost_turn_id.is_empty()
        && lody_ports::is_user_turn_repair_candidate_entry(&found.entry, request)
}

/// Conditionally updates an unsealed, locally owned Roost primary turn in place
/// in its resolved room (`{ws}:sh:{sid}` or legacy `session-{sid}`) against the
/// initially verified physical `(roost_turn_id, next_seq)` without retrying with
/// a newly fetched `next_seq` or writing into another room/segment.
pub(super) fn repair_roost_user_turn_status_if_matches(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    let room = resolve_roost_active_room(hub, workspace_id, session_id)?;
    let Some(found) =
        lookup_projected_roost_entry_for_room(hub, workspace_id, &room, &request.turn_id)?
    else {
        return Ok(lody_ports::LoroUserTurnRepairOutcome {
            applied: false,
            is_roost: true,
        });
    };
    let seed = hub.roost_writer_seed_b64().to_string();
    let local_owner_hex = derive_roost_owner_hex(&seed)?;
    if !can_repair_primary_in_place(&found, &local_owner_hex, request) {
        return Ok(lody_ports::LoroUserTurnRepairOutcome {
            applied: false,
            is_roost: true,
        });
    }

    let mut repaired_entry = found.primary_entry.clone();
    let Some(obj) = repaired_entry.as_object_mut() else {
        return Ok(lody_ports::LoroUserTurnRepairOutcome {
            applied: false,
            is_roost: true,
        });
    };
    late_repair::apply_user_turn_repair_fields(obj, request);
    if repaired_entry == found.primary_entry {
        return Ok(lody_ports::LoroUserTurnRepairOutcome {
            applied: false,
            is_roost: true,
        });
    }

    let ops = build_primary_inplace_edit_ops(&found, &repaired_entry)?;
    if ops.is_empty() {
        return Ok(lody_ports::LoroUserTurnRepairOutcome {
            applied: false,
            is_roost: true,
        });
    }

    let target_turn_id_hex = found.roost_turn_id;
    let expected_seq = found.next_seq;
    match edit_existing_turn(
        RoostRoomWriter {
            hub,
            workspace_id,
            room: &room,
            seed: &seed,
        },
        &target_turn_id_hex,
        expected_seq,
        ops,
        false,
    ) {
        Ok((_next_seq, _sealed)) => Ok(lody_ports::LoroUserTurnRepairOutcome {
            applied: true,
            is_roost: true,
        }),
        Err(err) => {
            if err.kind == PortErrorKind::Conflict {
                return Ok(lody_ports::LoroUserTurnRepairOutcome {
                    applied: false,
                    is_roost: true,
                });
            }
            if let Ok(latest_opt) =
                lookup_projected_roost_entry_for_room(hub, workspace_id, &room, &request.turn_id)
            {
                let still_same_editable = latest_opt.is_some_and(|latest| {
                    latest.roost_turn_id == target_turn_id_hex
                        && latest.next_seq == expected_seq
                        && can_repair_primary_in_place(&latest, &local_owner_hex, request)
                });
                if !still_same_editable {
                    return Ok(lody_ports::LoroUserTurnRepairOutcome {
                        applied: false,
                        is_roost: true,
                    });
                }
            }
            Err(err)
        }
    }
}

#[cfg(test)]
pub(super) fn roost_test_edit_turn_at_seq(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    business_id: &str,
    expected_next_seq: u64,
    entry: &Value,
) -> PortResult<u64> {
    let room = resolve_roost_active_room(hub, workspace_id, session_id)?;
    let found = lookup_projected_roost_entry_for_room(hub, workspace_id, &room, business_id)?
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!("Roost turn '{business_id}' not found"),
            )
        })?;
    let seed = hub.roost_writer_seed_b64().to_string();
    let ops = build_primary_inplace_edit_ops(&found, entry)?;
    let (next_seq, _sealed) = edit_existing_turn(
        RoostRoomWriter {
            hub,
            workspace_id,
            room: &room,
            seed: &seed,
        },
        &found.roost_turn_id,
        expected_next_seq,
        ops,
        false,
    )?;
    Ok(next_seq)
}

#[cfg(test)]
pub(super) fn roost_test_seed_legacy_raw_turn(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<String> {
    let room = legacy_roost_room(session_id);
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let seed = hub.roost_writer_seed_b64().to_string();
    let content_json = serde_json::to_string(&json!({ "rawEntry": entry }))
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let key_b64 = entry_business_id(entry).map(|s| STANDARD.encode(s.as_bytes()));
    let write = match key_b64 {
        Some(key_b64) => RoostBatchWrite::CreateOnce {
            key_b64,
            parents: Vec::new(),
            content_json,
        },
        None => RoostBatchWrite::Create {
            parents: Vec::new(),
            content_json,
        },
    };
    let (turn_id_hex, next_seq, _) = execute_batch(hub, workspace_id, &room, &seed, vec![write])?;
    if seal {
        let (_next_seq, _sealed) = edit_existing_turn(
            RoostRoomWriter {
                hub,
                workspace_id,
                room: &room,
                seed: &seed,
            },
            &turn_id_hex,
            next_seq,
            Vec::new(),
            true,
        )?;
    }
    Ok(turn_id_hex)
}

#[cfg(test)]
pub(super) fn roost_test_create_turn_with_seed(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    seed: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<String> {
    let room = resolve_roost_active_room(hub, workspace_id, session_id)?;
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let business_id = entry_business_id(entry).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "Roost test turn entry must carry a business id",
        )
    })?;
    let (turn_id_hex, _next_seq, _sealed) = create_lody_turn(
        RoostRoomWriter {
            hub,
            workspace_id,
            room: &room,
            seed,
        },
        business_id,
        "primary",
        Vec::new(),
        entry,
        seal,
    )?;
    Ok(turn_id_hex)
}
