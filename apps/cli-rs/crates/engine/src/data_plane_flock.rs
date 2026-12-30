use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireFlockHlc {
    physical_time: i64,
    logical_counter: i64,
}

pub(crate) fn encode_flock_vv(vv: &FlockVersionVector) -> PortResult<String> {
    let mut wire = BTreeMap::new();
    for (peer, hlc) in vv {
        wire.insert(
            peer.clone(),
            WireFlockHlc {
                physical_time: hlc.physical_time,
                logical_counter: hlc.logical_counter,
            },
        );
    }
    serde_json::to_string(&wire).map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

pub(super) fn decode_flock_vv(raw: Option<&str>) -> Option<FlockVersionVector> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let parsed: BTreeMap<String, WireFlockHlc> = serde_json::from_str(text).ok()?;
    let mut out = FlockVersionVector::new();
    for (peer, hlc) in parsed {
        out.insert(
            peer,
            Hlc {
                physical_time: hlc.physical_time,
                logical_counter: hlc.logical_counter,
            },
        );
    }
    Some(out)
}

pub(super) fn parse_flock_clock(clock: &str) -> PortResult<(String, Hlc)> {
    let invalid = |msg: &str| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("flock import_json failed: {msg}"),
        )
    };
    let first = clock.find(',').ok_or_else(|| invalid("invalid clock"))?;
    let second_rel = clock[first + 1..]
        .find(',')
        .ok_or_else(|| invalid("invalid clock"))?;
    let second = first + 1 + second_rel;
    let physical = clock[..first]
        .parse::<i64>()
        .ok()
        .filter(|&v| v >= 0)
        .ok_or_else(|| invalid("invalid clock physical_time"))?;
    let logical = clock[first + 1..second]
        .parse::<i64>()
        .ok()
        .filter(|&v| v >= 0)
        .ok_or_else(|| invalid("invalid clock logical_counter"))?;
    let peer = &clock[second + 1..];
    if peer.len() >= 128 {
        return Err(invalid("invalid peer_id length"));
    }
    Ok((
        peer.to_string(),
        Hlc {
            physical_time: physical,
            logical_counter: logical,
        },
    ))
}

pub(crate) fn merge_hlc_into_vv(acc: &mut FlockVersionVector, peer: String, hlc: Hlc) {
    acc.entry(peer)
        .and_modify(|cur| {
            if (hlc.physical_time, hlc.logical_counter) > (cur.physical_time, cur.logical_counter) {
                *cur = hlc;
            }
        })
        .or_insert(hlc);
}

pub(super) fn merge_export_bundle_versions(
    acc: &mut FlockVersionVector,
    bundle: &ExportBundle,
) -> PortResult<()> {
    for record in bundle.entries.values() {
        let (peer, hlc) = parse_flock_clock(&record.c)?;
        merge_hlc_into_vv(acc, peer, hlc);
    }
    Ok(())
}

pub(crate) fn build_flock_import_request(
    namespace: &str,
    room: &RoomKey,
    parsed: ExportBundle,
    enqueue_outbox: bool,
) -> PortResult<(ClientRequest, FlockVersionVector, usize)> {
    let mut delta_vv = FlockVersionVector::new();
    merge_export_bundle_versions(&mut delta_vv, &parsed)?;
    let report = ChangeReport::from_export_bundle(parsed).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("flock import_json failed: {e}"),
        )
    })?;
    let compact_delta = report
        .to_compact_delta()
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let compact_len = compact_delta.len();
    let req = ClientRequest::ImportRoomState {
        namespace: namespace.to_string(),
        room: room.clone(),
        snapshot_b64: None,
        updates_b64: vec![STANDARD.encode(&compact_delta)],
        enqueue_outbox,
        writer: None,
    };
    Ok((req, delta_vv, compact_len))
}

pub(super) fn room_key_for(workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> RoomKey {
    match room {
        DataPlaneRoom::Meta => RoomKey::meta(),
        DataPlaneRoom::Doc { doc_id } => RoomKey::doc(doc_id.clone()),
        DataPlaneRoom::FlockDoc { flock_doc_id } => RoomKey::flock(flock_doc_id.clone()),
        DataPlaneRoom::RoostStream { session_id } => RoomKey::new(
            loro_repo_engine::RoomKind::RoostStream,
            format!("{}:sh:{session_id}", workspace_id.0),
        ),
    }
}
