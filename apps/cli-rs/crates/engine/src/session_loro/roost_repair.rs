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

fn read_room_event_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> PortResult<Option<u64>> {
    let Some(val) = roost_read_query(hub, workspace_id, room, RoostQuery::Changes)? else {
        return Ok(None);
    };
    val.get("cursor")
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<u64>().ok())
        .map(Some)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "roost changes response missing valid cursor",
            )
        })
}

fn lookup_projected_roost_entry_with_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    business_id: &str,
) -> PortResult<Option<(ProjectedRoostEntry, u64)>> {
    match roost_index::ensure_roost_index_caught_up(hub, workspace_id, room)? {
        roost_index::IndexCatchupOutcome::Ready { meta, .. } => {
            let entry = roost_index::lookup_indexed_business(hub, workspace_id, room, business_id)?
                .existing;
            Ok(entry.map(|found| (found, meta.event_cursor)))
        }
        roost_index::IndexCatchupOutcome::UseFullProjection => {
            let Some(cursor_before) = read_room_event_cursor(hub, workspace_id, room)? else {
                return Ok(None);
            };
            let projection = read_room_projection(hub, workspace_id, room)?;
            let Some(cursor_after) = read_room_event_cursor(hub, workspace_id, room)? else {
                return Ok(None);
            };
            if cursor_after != cursor_before {
                return Ok(None);
            }
            let found = projection
                .visible
                .into_iter()
                .rev()
                .find(|p| entry_business_id(&p.entry) == Some(business_id));
            Ok(found.map(|p| (p, cursor_before)))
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

fn repair_roost_user_turn_status_with_hook(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
    after_read: Option<&mut dyn FnMut() -> PortResult<()>>,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    let room = resolve_roost_active_room(hub, workspace_id, session_id)?;
    let Some((found, observed_cursor)) =
        lookup_projected_roost_entry_with_cursor(hub, workspace_id, &room, &request.turn_id)?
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
    if let Some(hook) = after_read {
        hook()?;
    }

    let target_turn_id_hex = found.roost_turn_id;
    let expected_seq = found.next_seq;
    match edit_existing_turn_at_cursor(
        RoostRoomWriter {
            hub,
            workspace_id,
            room: &room,
            seed: &seed,
        },
        &target_turn_id_hex,
        expected_seq,
        observed_cursor,
        ops,
    ) {
        Ok(_next_seq) => Ok(lody_ports::LoroUserTurnRepairOutcome {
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
                lookup_projected_roost_entry_with_cursor(hub, workspace_id, &room, &request.turn_id)
            {
                let still_same_snapshot = latest_opt.is_some_and(|(latest, latest_cursor)| {
                    latest_cursor == observed_cursor
                        && latest.roost_turn_id == target_turn_id_hex
                        && latest.next_seq == expected_seq
                        && can_repair_primary_in_place(&latest, &local_owner_hex, request)
                });
                if !still_same_snapshot {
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

/// Conditionally updates an unsealed, locally owned Roost primary turn in place
/// in its resolved room (`{ws}:sh:{sid}` or legacy `session-{sid}`) against both
/// the initially verified physical `(roost_turn_id, next_seq)` and the initially
/// observed same-room event cursor, without refreshing cursor/seq to overwrite.
pub(in crate::session_loro) fn repair_roost_user_turn_status_if_matches(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    repair_roost_user_turn_status_with_hook(hub, workspace_id, session_id, request, None)
}

#[cfg(test)]
pub(in crate::session_loro) fn roost_test_repair_with_after_read_hook(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
    after_read: &mut dyn FnMut() -> PortResult<()>,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    repair_roost_user_turn_status_with_hook(
        hub,
        workspace_id,
        session_id,
        request,
        Some(after_read),
    )
}

#[cfg(test)]
pub(in crate::session_loro) fn roost_test_edit_turn_at_seq(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    business_id: &str,
    expected_next_seq: u64,
    entry: &Value,
) -> PortResult<u64> {
    let room = resolve_roost_active_room(hub, workspace_id, session_id)?;
    let (found, _cursor) =
        lookup_projected_roost_entry_with_cursor(hub, workspace_id, &room, business_id)?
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
pub(in crate::session_loro) fn roost_test_seed_legacy_raw_turn(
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
pub(in crate::session_loro) fn roost_test_create_turn_with_seed(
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

#[cfg(test)]
pub(in crate::session_loro) fn roost_test_append_cancel_state_with_seed(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    seed: &str,
    business_id: &str,
    canceled_entry: &Value,
) -> PortResult<String> {
    let room = resolve_roost_active_room(hub, workspace_id, session_id)?;
    let (found, used_segments) =
        match roost_index::ensure_roost_index_caught_up(hub, workspace_id, &room)? {
            roost_index::IndexCatchupOutcome::Ready { .. } => {
                let lookup =
                    roost_index::lookup_indexed_business(hub, workspace_id, &room, business_id)?;
                (lookup.existing, lookup.used_segments)
            }
            roost_index::IndexCatchupOutcome::UseFullProjection => {
                let projection = read_room_projection(hub, workspace_id, &room)?;
                let found = projection
                    .visible
                    .into_iter()
                    .rev()
                    .find(|p| entry_business_id(&p.entry) == Some(business_id));
                let segs = projection
                    .used_segments_by_business
                    .get(business_id)
                    .cloned()
                    .unwrap_or_default();
                (found, segs)
            }
        };
    let found = found.ok_or_else(|| {
        PortError::new(
            PortErrorKind::NotFound,
            format!("Roost turn '{business_id}' not found"),
        )
    })?;
    let owner_hex = derive_roost_owner_hex(seed)?;
    let seg_opt = (!used_segments.is_empty()).then_some(&used_segments);
    let segment_id = choose_state_segment_id(seg_opt, &found.roost_turn_id, &owner_hex);
    let state_content = build_roost_message_state_content(
        &found.primary_entry,
        &found.roost_turn_id,
        canceled_entry,
    );
    let (state_turn_id, _next_seq, _sealed) = create_lody_turn(
        RoostRoomWriter {
            hub,
            workspace_id,
            room: &room,
            seed,
        },
        business_id,
        &segment_id,
        Vec::new(),
        &state_content,
        true,
    )?;
    Ok(state_turn_id)
}
