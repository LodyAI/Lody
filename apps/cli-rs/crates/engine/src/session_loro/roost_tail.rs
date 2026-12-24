//! The Roost side of edit-and-resend: supersede the edited tail and append its replacement.

use super::*;

/// Retires every visible turn from `from_business_id` on with one sealed supersession and
/// appends `replacement`, in a single batch (TS `supersedeAndAppend`).
pub(in crate::session_loro) fn roost_replace_tail_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    from_business_id: &str,
    replacement: &Value,
) -> PortResult<()> {
    let room = resolve_roost_active_room(hub, workspace_id, session_id)?;
    let owner_b64 = hub.roost_owner_b64().to_string();
    let local_owner_hex = roost_owner_hex(&owner_b64)?;
    let writer = RoostRoomWriter {
        hub,
        workspace_id,
        room: &room,
        owner_b64: &owner_b64,
    };
    let mut projection = read_room_projection(hub, workspace_id, &room)?;
    let start = projection
        .visible
        .iter()
        .position(|p| entry_business_id(&p.entry) == Some(from_business_id))
        .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "the edited turn is gone"))?;
    if projection.visible[start + 1..]
        .iter()
        .any(|p| p.entry.get("role").and_then(Value::as_str) == Some("user"))
    {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "a newer message arrived during the edit",
        ));
    }
    // A supersession names sealed turns only; seal what this daemon left open.
    let mut sealed_any = false;
    for turn in &projection.visible[start..] {
        if !turn.sealed && turn.owner_hex == local_owner_hex {
            edit_existing_turn(writer, &turn.roost_turn_id, turn.next_seq, Vec::new(), true)?;
            sealed_any = true;
        }
    }
    if sealed_any {
        projection = read_room_projection(hub, workspace_id, &room)?;
    }
    let parent = |turn: &ProjectedRoostEntry| {
        let hash_hex = turn.sealed_hash.clone().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Conflict,
                "a turn after the edit is still open",
            )
        })?;
        Ok::<_, PortError>(RoostParentRef {
            id: turn.roost_turn_id.clone(),
            hash_hex,
        })
    };
    let mut targets = projection.visible[start..]
        .iter()
        .map(parent)
        .collect::<PortResult<Vec<_>>>()?;
    targets.sort_by(|a, b| a.id.cmp(&b.id));
    let previous = projection.visible[..start]
        .iter()
        .rev()
        .find(|turn| turn.sealed)
        .map(parent)
        .transpose()?;

    let business_id = entry_business_id(replacement)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "turn entry has no id"))?;
    let supersedes: Vec<&str> = targets.iter().map(|t| t.id.as_str()).collect();
    let supersession = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "supersession",
            "businessId": format!("edit-{business_id}"),
            "segmentId": "supersession",
        },
        "content": { "version": "1", "supersedes": supersedes },
        "attachments": [],
    });
    let segment_id = choose_primary_segment_id(
        projection.used_segments_by_business.get(business_id),
        business_id,
        replacement,
    );
    let message = build_lody_message_envelope(business_id, &segment_id, replacement);
    let mut writes = Vec::new();
    for (key_b64, parents, content) in [
        (
            lody_message_binding_key_b64(
                "supersession",
                &format!("edit-{business_id}"),
                "supersession",
            ),
            targets,
            supersession,
        ),
        (
            lody_message_binding_key_b64("message", business_id, &segment_id),
            previous.into_iter().collect(),
            message,
        ),
    ] {
        writes.push(RoostBatchWrite::CreateOnce {
            key_b64: key_b64.clone(),
            parents,
            content_json: serde_json::to_string(&content)
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?,
        });
        writes.push(RoostBatchWrite::SealOnce {
            key_b64,
            expected_next_seq: 1,
        });
    }
    execute_batch(hub, workspace_id, &room, &owner_b64, writes)?;
    Ok(())
}
