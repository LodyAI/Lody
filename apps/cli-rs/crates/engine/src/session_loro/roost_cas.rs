use super::*;
use parking_lot::MutexGuard;

const MAX_ROOST_CAS_RETRIES: usize = 8;

enum CursorLookup {
    Found {
        entry: Box<ProjectedRoostEntry>,
        used_segments: HashSet<String>,
        observed_cursor: u64,
    },
    NotFound,
    RetryProjection,
}

fn lookup_entry_with_cursor_and_segments(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    business_id: &str,
) -> PortResult<CursorLookup> {
    match roost_index::ensure_roost_index_caught_up(hub, workspace_id, room)? {
        roost_index::IndexCatchupOutcome::Ready { meta, .. } => {
            let lookup =
                roost_index::lookup_indexed_business(hub, workspace_id, room, business_id)?;
            match lookup.existing {
                Some(entry) => Ok(CursorLookup::Found {
                    entry: Box::new(entry),
                    used_segments: lookup.used_segments,
                    observed_cursor: meta.event_cursor,
                }),
                None => Ok(CursorLookup::NotFound),
            }
        }
        roost_index::IndexCatchupOutcome::UseFullProjection => {
            let Some(cursor_before) =
                roost_repair::read_room_event_cursor(hub, workspace_id, room)?
            else {
                return Ok(CursorLookup::NotFound);
            };
            let _proj_guard = roost_repair::enter_projection_reason(
                "roost_cas::lookup",
                roost_repair::current_projection_reason().1,
            );
            let projection = read_room_projection(hub, workspace_id, room)?;
            let Some(cursor_after) = roost_repair::read_room_event_cursor(hub, workspace_id, room)?
            else {
                return Ok(CursorLookup::NotFound);
            };
            if cursor_after != cursor_before {
                return Ok(CursorLookup::RetryProjection);
            }
            let Some(entry) = projection
                .visible
                .into_iter()
                .rev()
                .find(|p| entry_business_id(&p.entry) == Some(business_id))
            else {
                return Ok(CursorLookup::NotFound);
            };
            let used_segments = projection
                .used_segments_by_business
                .get(business_id)
                .cloned()
                .unwrap_or_default();
            Ok(CursorLookup::Found {
                entry: Box::new(entry),
                used_segments,
                observed_cursor: cursor_before,
            })
        }
    }
}

fn build_lody_create_writes(
    business_id: &str,
    segment_id: &str,
    parents: Vec<RoostParentRef>,
    content: &Value,
    seal: bool,
) -> PortResult<Vec<RoostBatchWrite>> {
    let envelope = build_lody_message_envelope(business_id, segment_id, content);
    let key_b64 = lody_message_binding_key_b64("message", business_id, segment_id);
    let content_json = serde_json::to_string(&envelope)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let mut writes = vec![RoostBatchWrite::CreateOnce {
        key_b64: key_b64.clone(),
        parents,
        content_json,
    }];
    if seal {
        writes.push(RoostBatchWrite::SealOnce {
            key_b64,
            expected_next_seq: 1,
        });
    }
    Ok(writes)
}

struct ProjectedUpdateTarget<'a> {
    local_owner_hex: &'a str,
    business_id: &'a str,
    found: &'a ProjectedRoostEntry,
    used_segments: &'a HashSet<String>,
    observed_cursor: u64,
}

fn write_projected_entry_update_at_cursor(
    writer: RoostRoomWriter<'_>,
    target: &ProjectedUpdateTarget<'_>,
    next_entry: &Value,
    seal: bool,
) -> PortResult<ConditionalTurnEdit> {
    let ProjectedUpdateTarget {
        local_owner_hex,
        business_id,
        found,
        used_segments,
        observed_cursor,
    } = *target;
    if found.entry == *next_entry {
        if seal
            && !found.sealed
            && found.latest_state.is_none()
            && found.owner_hex == local_owner_hex
        {
            let writes =
                build_edit_and_seal_writes(&found.roost_turn_id, found.next_seq, Vec::new(), true);
            return classify_conditional_roost_edit_result(execute_batch_raw(
                writer.hub,
                writer.workspace_id,
                writer.room,
                writer.owner_b64,
                writes,
                Some(observed_cursor),
            ));
        }
        if seal
            && let Some(st) = &found.latest_state
            && !st.sealed
            && st.owner_hex == local_owner_hex
        {
            let writes = build_edit_and_seal_writes(&st.turn_id, st.next_seq, Vec::new(), true);
            return classify_conditional_roost_edit_result(execute_batch_raw(
                writer.hub,
                writer.workspace_id,
                writer.room,
                writer.owner_b64,
                writes,
                Some(observed_cursor),
            ));
        }
        return Ok(ConditionalTurnEdit::Applied);
    }

    // In-place primary edit when unsealed, locally owned, and no state segment overlays it.
    if !found.sealed && found.latest_state.is_none() && found.owner_hex == local_owner_hex {
        let ops = roost_repair::build_primary_inplace_edit_ops(found, next_entry)?;
        let writes = build_edit_and_seal_writes(&found.roost_turn_id, found.next_seq, ops, seal);
        if writes.is_empty() {
            return Ok(ConditionalTurnEdit::Applied);
        }
        return classify_conditional_roost_edit_result(execute_batch_raw(
            writer.hub,
            writer.workspace_id,
            writer.room,
            writer.owner_b64,
            writes,
            Some(observed_cursor),
        ));
    }

    // Sealed or foreign-owned primary: write or update a writer-scoped `state` segment.
    let state_content = build_roost_message_state_content(
        &found.primary_entry,
        &found.roost_turn_id,
        found.uses_lody_envelope.then_some(business_id),
        next_entry,
    );
    if let Some(st) = &found.latest_state
        && !st.sealed
        && st.owner_hex == local_owner_hex
    {
        let ops = if st.content == state_content {
            Vec::new()
        } else {
            vec![RoostBatchWriteOp::Set {
                path: vec![RoostPathSegment::Key("content".to_string())],
                value_json: serde_json::to_string(&state_content)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
            }]
        };
        let writes = build_edit_and_seal_writes(&st.turn_id, st.next_seq, ops, seal);
        if writes.is_empty() {
            return Ok(ConditionalTurnEdit::Applied);
        }
        return classify_conditional_roost_edit_result(execute_batch_raw(
            writer.hub,
            writer.workspace_id,
            writer.room,
            writer.owner_b64,
            writes,
            Some(observed_cursor),
        ));
    }

    let seg_opt = (!used_segments.is_empty()).then_some(used_segments);
    let segment_id = choose_state_segment_id(seg_opt, &found.roost_turn_id, local_owner_hex);
    let parents = found
        .sealed_hash
        .as_ref()
        .map(|h| {
            vec![RoostParentRef {
                id: found.roost_turn_id.clone(),
                hash_hex: h.clone(),
            }]
        })
        .unwrap_or_default();
    let writes = build_lody_create_writes(business_id, &segment_id, parents, &state_content, seal)?;
    classify_conditional_roost_edit_result(execute_batch_raw(
        writer.hub,
        writer.workspace_id,
        writer.room,
        writer.owner_b64,
        writes,
        Some(observed_cursor),
    ))
}

fn update_entry_by_id_with_hook<F>(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    business_id: &str,
    mut apply_delta: F,
    mut after_read: Option<&mut dyn FnMut(usize) -> PortResult<()>>,
) -> PortResult<bool>
where
    F: FnMut(&mut Value) -> bool,
{
    let owner_b64 = hub.roost_owner_b64().to_string();
    let local_owner_hex = roost_owner_hex(&owner_b64)?;

    for attempt in 0..MAX_ROOST_CAS_RETRIES {
        let room = canonical_roost_room(workspace_id, session_id)?;
        hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
        let (found, used_segments, observed_cursor) =
            match lookup_entry_with_cursor_and_segments(hub, workspace_id, &room, business_id)? {
                CursorLookup::Found {
                    entry,
                    used_segments,
                    observed_cursor,
                } => (entry, used_segments, observed_cursor),
                CursorLookup::NotFound => return Ok(false),
                CursorLookup::RetryProjection => continue,
            };

        let mut next_entry = found.entry.clone();
        if !apply_delta(&mut next_entry) || next_entry == found.entry {
            return Ok(false);
        }

        if let Some(hook) = after_read.as_deref_mut() {
            hook(attempt)?;
        }

        let outcome = write_projected_entry_update_at_cursor(
            RoostRoomWriter {
                hub,
                workspace_id,
                room: &room,
                owner_b64: &owner_b64,
            },
            &ProjectedUpdateTarget {
                local_owner_hex: &local_owner_hex,
                business_id,
                found: &found,
                used_segments: &used_segments,
                observed_cursor,
            },
            &next_entry,
            false,
        )?;
        match outcome {
            ConditionalTurnEdit::Applied => return Ok(true),
            ConditionalTurnEdit::PreconditionUnmet => continue,
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        format!("roost entry '{business_id}' update exceeded CAS retry limit"),
    ))
}

/// Applies a business delta to an existing Roost entry by `business_id` under a
/// caller-held `session_doc_lock`, retrying on concurrent stale/conflict/sealed
/// CAS mismatches by re-reading the latest state and re-applying `apply_delta`.
pub(in crate::session_loro) fn roost_update_entry_by_id_locked<F>(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    business_id: &str,
    apply_delta: F,
    _doc_guard: &MutexGuard<'_, ()>,
) -> PortResult<bool>
where
    F: FnMut(&mut Value) -> bool,
{
    update_entry_by_id_with_hook(
        hub,
        workspace_id,
        session_id,
        business_id,
        apply_delta,
        None,
    )
}

/// Promotes a `pending_apply` user turn back to `pending` under a caller-held
/// `session_doc_lock`, guarding the multi-copy requeue check with room event
/// cursor CAS so concurrent status changes trigger a fresh re-read and re-check.
pub(in crate::session_loro) fn roost_promote_pending_apply_user_turn_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
    _doc_guard: &MutexGuard<'_, ()>,
) -> PortResult<Option<String>> {
    let owner_b64 = hub.roost_owner_b64().to_string();
    let local_owner_hex = roost_owner_hex(&owner_b64)?;

    for _attempt in 0..MAX_ROOST_CAS_RETRIES {
        let room = canonical_roost_room(workspace_id, session_id)?;
        hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
        let Some(cursor_before) = roost_repair::read_room_event_cursor(hub, workspace_id, &room)?
        else {
            return Ok(None);
        };
        let _proj_guard =
            roost_repair::enter_projection_reason("roost_cas::promote_pending_apply", "scan");
        let projection = read_room_projection(hub, workspace_id, &room)?;
        let Some(cursor_after) = roost_repair::read_room_event_cursor(hub, workspace_id, &room)?
        else {
            return Ok(None);
        };
        if cursor_after != cursor_before {
            continue;
        }

        let copies: Vec<&ProjectedRoostEntry> = projection
            .visible
            .iter()
            .filter(|p| {
                p.entry.get("role").and_then(Value::as_str) == Some("user")
                    && p.entry.get("id").and_then(Value::as_str) == Some(turn_id)
            })
            .collect();
        let all_requeueable = copies.iter().all(|c| {
            matches!(
                c.entry.get("status").and_then(Value::as_str),
                Some("pending_apply" | "pending" | "seen")
            )
        });
        let Some(canonical) = copies.last().copied() else {
            return Ok(None);
        };
        if !all_requeueable
            || canonical.entry.get("status").and_then(Value::as_str) != Some("pending_apply")
        {
            return Ok(None);
        }

        let mut updated = canonical.entry.clone();
        if let Some(obj) = updated.as_object_mut() {
            obj.insert("status".to_string(), json!("pending"));
            obj.insert("read".to_string(), json!(false));
        }
        let used_segments = projection
            .used_segments_by_business
            .get(turn_id)
            .cloned()
            .unwrap_or_default();

        match write_projected_entry_update_at_cursor(
            RoostRoomWriter {
                hub,
                workspace_id,
                room: &room,
                owner_b64: &owner_b64,
            },
            &ProjectedUpdateTarget {
                local_owner_hex: &local_owner_hex,
                business_id: turn_id,
                found: canonical,
                used_segments: &used_segments,
                observed_cursor: cursor_before,
            },
            &updated,
            false,
        )? {
            ConditionalTurnEdit::Applied => return Ok(Some("promoted".to_string())),
            ConditionalTurnEdit::PreconditionUnmet => continue,
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        format!("roost promote pending_apply for '{turn_id}' exceeded CAS retry limit"),
    ))
}

/// Retries a Roost read-check-append operation under a caller-held
/// `session_doc_lock` when an underlying Roost CAS/stale/sealed precondition
/// fails, re-running `op` from scratch so existence/idempotency checks always
/// inspect the latest state.
pub(in crate::session_loro) fn retry_roost_locked_write<T, F>(
    mut op: F,
    _doc_guard: &MutexGuard<'_, ()>,
) -> PortResult<T>
where
    F: FnMut() -> PortResult<T>,
{
    let mut attempt = 0usize;
    loop {
        match op() {
            Ok(val) => return Ok(val),
            Err(err)
                if attempt.saturating_add(1) < MAX_ROOST_CAS_RETRIES
                    && is_retryable_roost_port_err(&err) =>
            {
                attempt = attempt.saturating_add(1);
            }
            Err(err) => return Err(err),
        }
    }
}

pub(super) fn is_retryable_roost_port_err(err: &PortError) -> bool {
    if err.kind == PortErrorKind::Conflict {
        let msg = err.message();
        // Never retry semantic identity conflicts where the same turn id already
        // exists with different content.
        if msg.contains("already exists with different content")
            || msg.contains("identity conflict")
        {
            return false;
        }
        return true;
    }
    if err.kind == PortErrorKind::InvalidInput {
        let msg = err.message();
        return msg.starts_with("roost:stale:")
            || msg == "roost:conflict"
            || msg.starts_with("roost:sealed:");
    }
    false
}

#[cfg(test)]
pub(in crate::session_loro) fn roost_test_update_entry_with_after_read_hook<F>(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    business_id: &str,
    apply_delta: F,
    after_read: &mut dyn FnMut(usize) -> PortResult<()>,
) -> PortResult<bool>
where
    F: FnMut(&mut Value) -> bool,
{
    let doc_lock = hub.session_doc_lock(workspace_id, session_id);
    let _doc_guard = doc_lock.lock();
    update_entry_by_id_with_hook(
        hub,
        workspace_id,
        session_id,
        business_id,
        apply_delta,
        Some(after_read),
    )
}
