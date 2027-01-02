//! The Roost side of edit-and-resend: supersede the edited tail and append its replacement.

use super::*;
use lody_ports::data_plane::LocalEditSource;

/// Retires every visible turn from `from_business_id` on with one sealed supersession and
/// appends `replacement`, in a single batch (TS `supersedeAndAppend`).
pub(in crate::session_loro) fn roost_replace_tail_locked(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    from_business_id: &str,
    replacement: &Value,
    local_source: Option<&LocalEditSource>,
) -> PortResult<()> {
    let room = canonical_roost_room(workspace_id, session_id)?;
    let owner_b64 = hub.roost_owner_b64().to_string();
    let local_owner_hex = roost_owner_hex(&owner_b64)?;
    let writer = RoostRoomWriter {
        hub,
        workspace_id,
        room: &room,
        owner_b64: &owner_b64,
    };
    let _proj_guard = roost_repair::enter_projection_reason("roost_tail::replace_tail", "scan");
    let mut projection = read_room_projection(hub, workspace_id, &room)?;
    // A history upsert can retain the same business ID while the runtime
    // stops the old agent. Check the actual input under the document lock,
    // before sealing or superseding anything.
    let locate = |state: &RoomProjectionState| {
        let start = state
            .visible
            .iter()
            .position(|p| entry_business_id(&p.entry) == Some(from_business_id))
            .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "the edited turn is gone"))?;
        if local_source.is_some_and(|source| !source.matches(&state.visible[start].entry)) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "the edited input changed",
            ));
        }
        if state.visible[start + 1..]
            .iter()
            .any(|p| p.entry.get("role").and_then(Value::as_str) == Some("user"))
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "a newer message arrived during the edit",
            ));
        }
        Ok(start)
    };
    let mut start = locate(&projection)?;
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
        if local_source.is_some() {
            start = locate(&projection)?;
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{DataPlaneSyncPort as _, LoroSessionDocMutation, MachineId};

    #[test]
    fn local_rewrite_cannot_supersede_a_changed_input_with_the_same_business_id() {
        let hub = LoroEngineHub::in_memory(MachineId("machine".into()));
        let ws = WorkspaceId("lw_local".into());
        let sid = "edit-stale";
        let first = "12345678-1234-4abc-8def-0123456789ab";
        let second = "12345678-1234-4abc-8def-0123456789ac";
        let row = |image: &str| {
            let blocks = json!([
                {"type":"text","text":"original"},
                {
                    "type":"image","transport":"local","machineId":"machine",
                    "localImageId":image,"imageId":image,"mimeType":"image/png","sizeBytes":68
                }
            ]);
            json!({
                "id":"u1", "userId":"local:owner", "role":"user",
                "items":blocks, "inputConfig":{"prompt":"original", "inputBlocks":blocks}
            })
        };
        hub.roost_upsert_raw_entry(&ws, sid, &row(first)).unwrap();
        let original = hub.roost_read_raw_entries(&ws, sid).unwrap();
        let rewrite = LoroSessionDocMutation::ReplaceEditableTail {
            from_turn_id: "u1".into(),
            turn_id: "replacement".into(),
            user_id: "local:owner".into(),
            text: "edited".into(),
            input_config: json!({"prompt":"edited"}),
            timestamp: "2026-01-01T00:00:00Z".into(),
            e2ee_intent: None,
            local_source: Some(LocalEditSource::capture(&original[0])),
        };
        hub.roost_upsert_raw_entry(&ws, sid, &row(second)).unwrap();
        let current = hub.roost_read_raw_entries(&ws, sid).unwrap();
        assert_eq!(current[0]["items"][1]["localImageId"], second);
        let error = hub
            .mutate_loro_session_doc(&ws, sid, true, &rewrite)
            .unwrap_err();
        assert_eq!(error.kind(), PortErrorKind::Conflict);
        assert_eq!(hub.roost_read_raw_entries(&ws, sid).unwrap(), current);
    }
}
