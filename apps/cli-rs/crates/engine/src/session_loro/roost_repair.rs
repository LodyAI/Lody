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

#[cfg(test)]
thread_local! {
    static ROOST_PROJECTION_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(super) fn count_projection_call() {
    ROOST_PROJECTION_CALLS.with(|c| c.set(c.get().saturating_add(1)));
}

#[cfg(test)]
pub(in crate::session_loro) fn roost_test_take_projection_count() -> usize {
    ROOST_PROJECTION_CALLS.with(|c| c.replace(0))
}

thread_local! {
    static ROOST_PROJECTION_CALLER: std::cell::Cell<(&'static str, &'static str)> =
        const { std::cell::Cell::new(("unknown", "unspecified")) };
}

pub(crate) struct RoostProjectionGuard {
    prev: (&'static str, &'static str),
}

impl Drop for RoostProjectionGuard {
    fn drop(&mut self) {
        ROOST_PROJECTION_CALLER.with(|c| c.set(self.prev));
    }
}

pub(crate) fn enter_projection_reason(
    caller: &'static str,
    reason: &'static str,
) -> RoostProjectionGuard {
    let prev = ROOST_PROJECTION_CALLER.with(|c| c.replace((caller, reason)));
    RoostProjectionGuard { prev }
}

pub(in crate::session_loro) fn set_projection_reason(reason: &'static str) {
    ROOST_PROJECTION_CALLER.with(|c| {
        let (caller, _) = c.get();
        c.set((caller, reason));
    });
}

pub(super) fn current_projection_reason() -> (&'static str, &'static str) {
    ROOST_PROJECTION_CALLER.with(|c| c.get())
}

pub(crate) use roost_index::RoostPendingDelta;

pub(crate) fn roost_read_pending_delta(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    after_cursor: u64,
    max_events: usize,
    existing_candidates: &std::collections::BTreeSet<String>,
) -> PortResult<RoostPendingDelta> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    roost_index::read_pending_delta(
        hub,
        workspace_id,
        &room,
        after_cursor,
        max_events,
        existing_candidates,
    )
}

pub(crate) fn roost_read_event_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Option<u64>> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    read_room_event_cursor(hub, workspace_id, &room)
}

pub(crate) fn roost_has_completed_assistant_ended_at(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    user_turn_id: &str,
) -> PortResult<Option<bool>> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    roost_index::read_completed_assistant_ended_at_indexed(hub, workspace_id, &room, user_turn_id)
}

pub(super) fn read_room_event_cursor(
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
            let _proj_guard = enter_projection_reason(
                "roost_repair::lookup_with_cursor",
                current_projection_reason().1,
            );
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
    raw_result_override: Option<&mut dyn FnMut() -> Result<RpcResult, RepoError>>,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    let Some((found, observed_cursor)) =
        lookup_projected_roost_entry_with_cursor(hub, workspace_id, &room, &request.turn_id)?
    else {
        return Ok(lody_ports::LoroUserTurnRepairOutcome {
            applied: false,
            is_roost: true,
        });
    };
    let owner_b64 = hub.roost_owner_b64().to_string();
    let local_owner_hex = roost_owner_hex(&owner_b64)?;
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
    let outcome = match raw_result_override {
        Some(override_fn) => classify_conditional_roost_edit_result(override_fn())?,
        None => edit_existing_turn_at_cursor(
            RoostRoomWriter {
                hub,
                workspace_id,
                room: &room,
                owner_b64: &owner_b64,
            },
            &target_turn_id_hex,
            expected_seq,
            observed_cursor,
            ops,
        )?,
    };
    Ok(lody_ports::LoroUserTurnRepairOutcome {
        applied: outcome == ConditionalTurnEdit::Applied,
        is_roost: true,
    })
}

/// Conditionally updates an unsealed, locally owned Roost primary turn in place
/// against both the initially verified physical `(roost_turn_id, next_seq)` and the initially
/// observed same-room event cursor, without refreshing cursor/seq to overwrite.
pub(in crate::session_loro) fn repair_roost_user_turn_status_if_matches(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    repair_roost_user_turn_status_with_hook(hub, workspace_id, session_id, request, None, None)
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
        None,
    )
}

#[cfg(test)]
pub(in crate::session_loro) fn roost_test_repair_with_conditional_write_override(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    request: &lody_ports::LoroUserTurnStatusRepair,
    after_read: &mut dyn FnMut() -> PortResult<()>,
    raw_result_override: &mut dyn FnMut() -> Result<RpcResult, RepoError>,
) -> PortResult<lody_ports::LoroUserTurnRepairOutcome> {
    repair_roost_user_turn_status_with_hook(
        hub,
        workspace_id,
        session_id,
        request,
        Some(after_read),
        Some(raw_result_override),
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
    let room = canonical_roost_room(workspace_id, session_id)?;
    let (found, _cursor) =
        lookup_projected_roost_entry_with_cursor(hub, workspace_id, &room, business_id)?
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    format!("Roost turn '{business_id}' not found"),
                )
            })?;
    let owner_b64 = hub.roost_owner_b64().to_string();
    let ops = build_primary_inplace_edit_ops(&found, entry)?;
    let (next_seq, _sealed) = edit_existing_turn(
        RoostRoomWriter {
            hub,
            workspace_id,
            room: &room,
            owner_b64: &owner_b64,
        },
        &found.roost_turn_id,
        expected_next_seq,
        ops,
        false,
    )?;
    Ok(next_seq)
}

#[cfg(test)]
pub(in crate::session_loro) fn roost_test_create_turn_with_owner(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    owner_b64: &str,
    entry: &Value,
    seal: bool,
) -> PortResult<String> {
    let room = canonical_roost_room(workspace_id, session_id)?;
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
            owner_b64,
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
pub(in crate::session_loro) fn roost_test_append_cancel_state_with_owner(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    owner_b64: &str,
    business_id: &str,
    canceled_entry: &Value,
) -> PortResult<String> {
    let room = canonical_roost_room(workspace_id, session_id)?;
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
    let owner_hex = roost_owner_hex(owner_b64)?;
    let seg_opt = (!used_segments.is_empty()).then_some(&used_segments);
    let segment_id = choose_state_segment_id(seg_opt, &found.roost_turn_id, &owner_hex);
    let state_content = build_roost_message_state_content(
        &found.primary_entry,
        &found.roost_turn_id,
        found.uses_lody_envelope.then_some(business_id),
        canceled_entry,
    );
    let (state_turn_id, _next_seq, _sealed) = create_lody_turn(
        RoostRoomWriter {
            hub,
            workspace_id,
            room: &room,
            owner_b64,
        },
        business_id,
        &segment_id,
        Vec::new(),
        &state_content,
        true,
    )?;
    Ok(state_turn_id)
}
