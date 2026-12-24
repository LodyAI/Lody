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

#[derive(Deserialize)]
struct FlockBundleClockEntry {
    c: String,
}

#[derive(Deserialize)]
struct FlockBundleHeader {
    version: u32,
    entries: BTreeMap<String, FlockBundleClockEntry>,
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

pub(super) fn merge_flock_bundle_value_versions(
    acc: &mut FlockVersionVector,
    bundle: &Value,
) -> PortResult<bool> {
    let Ok(header) = FlockBundleHeader::deserialize(bundle) else {
        return Ok(false);
    };
    if header.entries.is_empty() {
        return Ok(false);
    }
    if header.version != 0 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!(
                "flock import_json failed: unsupported bundle version {}",
                header.version
            ),
        ));
    }
    for (raw_key, entry) in header.entries {
        if !matches!(serde_json::from_str::<Value>(&raw_key), Ok(Value::Array(_))) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "flock import_json failed: key is not an array json",
            ));
        }
        let (peer, hlc) = parse_flock_clock(&entry.c)?;
        merge_hlc_into_vv(acc, peer, hlc);
    }
    Ok(true)
}

pub(super) fn merge_flock_binary_versions(acc: &mut FlockVersionVector, bytes: &[u8]) -> bool {
    if bytes.starts_with(b"FLK2") || bytes.starts_with(b"FLOK") {
        if let Ok(mut flock) = Flock::from_file(bytes.to_vec().into(), "merge-vv".to_string()) {
            flock.set_read_cache_budget_bytes(0);
            for (peer, hlc) in flock.version() {
                merge_hlc_into_vv(acc, peer, hlc);
            }
            return true;
        }
        return false;
    }
    if bytes.starts_with(b"FLKD")
        && let Ok(report) = ChangeReport::from_compact_delta(bytes)
    {
        if report.entries.is_empty() {
            return false;
        }
        for entry in report.entries {
            merge_hlc_into_vv(acc, entry.value.clock.peer_id, entry.value.clock.hlc);
        }
        return true;
    }
    false
}

pub(crate) fn build_flock_import_request(
    namespace: &str,
    room: &RoomKey,
    parsed: ExportBundle,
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
        enqueue_outbox: true,
        writer: None,
    };
    Ok((req, delta_vv, compact_len))
}

pub(super) fn room_key_for(room: &DataPlaneRoom) -> RoomKey {
    match room {
        DataPlaneRoom::Meta => RoomKey::meta(),
        DataPlaneRoom::Doc { doc_id } => RoomKey::doc(doc_id.clone()),
        DataPlaneRoom::FlockDoc { flock_doc_id } => RoomKey::flock(flock_doc_id.clone()),
        DataPlaneRoom::RoostStream { session_id } => RoomKey::new(
            loro_repo_engine::RoomKind::RoostStream,
            format!("session-{session_id}"),
        ),
    }
}

#[derive(Serialize)]
struct BorrowedExportRecord<'a> {
    c: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    d: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    m: Option<&'a BTreeMap<String, Value>>,
}

pub(super) fn stream_flock_replica_to_json_chunks(
    replica: &mut Flock,
    have_vv: Option<&FlockVersionVector>,
    max_chunk_bytes: usize,
    on_chunk: &mut dyn FnMut(Vec<u8>) -> PortResult<()>,
) -> PortResult<usize> {
    let limit = max_chunk_bytes.max(16 * 1024);
    let mut buf: Vec<u8> = Vec::with_capacity(limit.min(256 * 1024));
    let mut entry_buf: Vec<u8> = Vec::with_capacity(1024);
    let mut chunk_seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut chunk_entries = 0usize;
    let mut chunk_count = 0usize;
    let mut stream_err: Option<PortError> = None;

    let visit_res = replica.visit_export_json(have_vv, None, None, |key, raw| {
        if stream_err.is_some() {
            return;
        }
        let key_json = match serde_json::to_string(&key) {
            Ok(s) => s,
            Err(e) => {
                stream_err = Some(PortError::new(PortErrorKind::Internal, e.to_string()));
                return;
            }
        };
        entry_buf.clear();
        if let Err(e) = serde_json::to_writer(&mut entry_buf, &key_json) {
            stream_err = Some(PortError::new(PortErrorKind::Internal, e.to_string()));
            return;
        }
        entry_buf.push(b':');
        let rec = BorrowedExportRecord {
            c: format!(
                "{},{},{}",
                raw.clock.hlc.physical_time, raw.clock.hlc.logical_counter, raw.clock.peer_id
            ),
            d: raw.data.as_ref(),
            m: raw.metadata.as_ref(),
        };
        if let Err(e) = serde_json::to_writer(&mut entry_buf, &rec) {
            stream_err = Some(PortError::new(PortErrorKind::Internal, e.to_string()));
            return;
        }
        // Flush before appending if the key already appeared in this chunk (multi-table
        // overlay) or if appending would exceed the soft target `limit`. A single valid
        // record larger than `limit` is always emitted intact in its own 1-entry chunk.
        let would_exceed = buf.len() + entry_buf.len() + 3 > limit;
        if chunk_entries > 0 && (chunk_seen.contains(&key_json) || would_exceed) {
            buf.extend_from_slice(b"}}");
            match on_chunk(std::mem::take(&mut buf)) {
                Ok(()) => {
                    chunk_count += 1;
                    chunk_entries = 0;
                    chunk_seen.clear();
                }
                Err(err) => {
                    stream_err = Some(err);
                    return;
                }
            }
        }
        if chunk_entries == 0 {
            buf.extend_from_slice(br#"{"version":0,"entries":{"#);
        } else {
            buf.push(b',');
        }
        buf.extend_from_slice(&entry_buf);
        chunk_seen.insert(key_json);
        chunk_entries += 1;
        if buf.len() + 2 >= limit {
            buf.extend_from_slice(b"}}");
            match on_chunk(std::mem::take(&mut buf)) {
                Ok(()) => {
                    chunk_count += 1;
                    chunk_entries = 0;
                    chunk_seen.clear();
                }
                Err(err) => {
                    stream_err = Some(err);
                }
            }
        }
    });
    if let Some(err) = stream_err {
        return Err(err);
    }
    match visit_res {
        Ok(report) if report.is_empty() => {}
        Ok(report) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                format!(
                    "flock visit_export_json skipped {} entries during export",
                    report.skipped.len()
                ),
            ));
        }
        Err(report) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                format!(
                    "flock visit_export_json storage scan failed ({} skipped)",
                    report.skipped.len()
                ),
            ));
        }
    }
    if chunk_entries > 0 {
        buf.extend_from_slice(b"}}");
        on_chunk(buf)?;
        chunk_count += 1;
    }
    Ok(chunk_count)
}
