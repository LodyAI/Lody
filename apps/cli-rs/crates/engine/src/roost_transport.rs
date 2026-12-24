use crate::hub::{LoroEngineHub, map_v2_err, wire_to_value};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    PortError, PortErrorKind, PortResult, RoostExportFramesBatch, RoostImportFramesOutcome,
    WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_engine::{ClientRequest, EncryptionPolicy, RepoError, RoomKey, RoomKind, RpcResult};
use loro_repo_types::{RoostIndexEntry, RoostIndexKey, RoostQuery};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const RST1_MAGIC: &[u8; 4] = b"RST1";
pub const MAX_ROOST_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_ROOST_BATCH_UPDATES: usize = 4096;
pub const MAX_ROOST_BATCH_BYTES: usize = 64 * 1024 * 1024;
const EVENTS_PAGE_LIMIT: usize = 256;
const ROOST_PENDING_TURNS_INDEX_TABLE: &str = "lody_streams_explicit_cursor_v1";
const ROOST_PENDING_TURNS_INDEX_KEY: &[u8] = b"lody-roost-pending-turns-v1";
const ROOST_MOVED_IN_INDEX_TABLE: &str = "lody_roost_moved_in_v1";
const ROOST_MOVED_IN_INDEX_KEY: &[u8] = b"event-cursor";

/// Builds the immutable local `RoomKind::RoostStream` key `session-{session_id}`.
pub fn roost_session_room_key(session_id: &str) -> PortResult<RoomKey> {
    if session_id.trim().is_empty() || session_id != session_id.trim() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid roost session id",
        ));
    }
    Ok(RoomKey::new(
        RoomKind::RoostStream,
        format!("session-{session_id}"),
    ))
}

fn push_varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 128 {
        out.push((value as u8) | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

fn varint_len(mut value: u64) -> usize {
    let mut len = 1usize;
    while value >= 128 {
        value >>= 7;
        len += 1;
    }
    len
}

fn read_varint(input: &mut &[u8]) -> PortResult<u64> {
    let mut value = 0u64;
    let mut shift = 0u32;
    for idx in 0..10 {
        let Some((&byte, rest)) = input.split_first() else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "truncated RST1 varint",
            ));
        };
        *input = rest;
        if idx == 9 && byte > 1 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "RST1 varint overflow",
            ));
        }
        value |= u64::from(byte & 0x7f) << shift;
        if (byte & 0x80) == 0 {
            if byte == 0 && idx > 0 {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "non-canonical RST1 varint",
                ));
            }
            return Ok(value);
        }
        shift += 7;
    }
    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "RST1 varint overflow",
    ))
}

/// Packs raw Roost update frames into the official `RST1` batch container.
pub fn pack_rst1_frames(frames: &[Vec<u8>]) -> PortResult<Vec<u8>> {
    if frames.len() > MAX_ROOST_BATCH_UPDATES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "roost RST1 batch exceeds max updates",
        ));
    }
    let mut total_len = RST1_MAGIC
        .len()
        .checked_add(varint_len(frames.len() as u64))
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "RST1 size overflow"))?;
    for frame in frames {
        if frame.len() > MAX_ROOST_FRAME_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "roost frame exceeds max frame size",
            ));
        }
        let item_len = varint_len(frame.len() as u64)
            .checked_add(frame.len())
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "RST1 size overflow"))?;
        total_len = total_len
            .checked_add(item_len)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "RST1 size overflow"))?;
    }
    if total_len > MAX_ROOST_BATCH_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "roost RST1 batch exceeds max bytes",
        ));
    }
    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(RST1_MAGIC);
    push_varint(&mut out, frames.len() as u64);
    for frame in frames {
        push_varint(&mut out, frame.len() as u64);
        out.extend_from_slice(frame);
    }
    Ok(out)
}

/// Unpacks an `RST1` container into raw Roost update frames.
pub fn unpack_rst1_frames(bytes: &[u8]) -> PortResult<Vec<Vec<u8>>> {
    if bytes.len() > MAX_ROOST_BATCH_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "roost RST1 batch exceeds max bytes",
        ));
    }
    let Some(mut rest) = bytes.strip_prefix(RST1_MAGIC) else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid RST1 magic header",
        ));
    };
    let count_u64 = read_varint(&mut rest)?;
    let count = usize::try_from(count_u64)
        .map_err(|err| PortError::new(PortErrorKind::InvalidInput, format!("RST1 count: {err}")))?;
    if count > MAX_ROOST_BATCH_UPDATES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "roost RST1 batch exceeds max updates",
        ));
    }
    let mut frames = Vec::with_capacity(count);
    for _ in 0..count {
        let len_u64 = read_varint(&mut rest)?;
        let len = usize::try_from(len_u64).map_err(|err| {
            PortError::new(PortErrorKind::InvalidInput, format!("RST1 len: {err}"))
        })?;
        if len > MAX_ROOST_FRAME_BYTES || len > rest.len() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid RST1 frame length",
            ));
        }
        let (frame, tail) = rest.split_at(len);
        frames.push(frame.to_vec());
        rest = tail;
    }
    if !rest.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "trailing bytes after RST1 batch",
        ));
    }
    Ok(frames)
}

fn roost_query_optional(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    query: RoostQuery,
) -> PortResult<Option<Value>> {
    match hub.engine().execute(ClientRequest::RoostRead {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        query,
    }) {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            let val = wire_to_value(&value)?;
            Ok(Some(val.get("data").cloned().unwrap_or(val)))
        }
        Ok(_) => Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected RPC result for RoostRead",
        )),
        Err(RepoError::RoomNotFound(_)) => Ok(None),
        Err(err) => Err(map_v2_err(err)),
    }
}

fn parse_u64_field(value: Option<&Value>, field_name: &str) -> PortResult<u64> {
    let Some(raw) = value else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!("missing roost field {field_name}"),
        ));
    };
    if let Some(n) = raw.as_u64() {
        return Ok(n);
    }
    if let Some(text) = raw.as_str() {
        return text.parse::<u64>().map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("invalid roost field {field_name}: {err}"),
            )
        });
    }
    Err(PortError::new(
        PortErrorKind::Internal,
        format!("unexpected roost field type for {field_name}"),
    ))
}

fn export_single_update_frame(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_id: &str,
    seq: u64,
) -> PortResult<Vec<u8>> {
    let Some(data) = roost_query_optional(
        hub,
        workspace_id,
        room,
        RoostQuery::ExportUpdates {
            turn_id: turn_id.to_string(),
            from: seq.to_string(),
            limit: 1,
        },
    )?
    else {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            format!("roost room {} missing during export", room.id),
        ));
    };
    let batch_b64 = data
        .get("batch_b64")
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing roost batch_b64"))?;
    let batch_bytes = STANDARD.decode(batch_b64).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("invalid roost batch_b64: {err}"),
        )
    })?;
    let mut frames = unpack_rst1_frames(&batch_bytes)?;
    if frames.len() != 1 {
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!(
                "expected 1 frame for roost update {turn_id}@{seq}, got {}",
                frames.len()
            ),
        ));
    }
    Ok(frames.remove(0))
}

fn roost_events_head_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> PortResult<u64> {
    let Some(data) = roost_query_optional(hub, workspace_id, room, RoostQuery::Changes)? else {
        return Ok(0);
    };
    parse_u64_field(data.get("cursor"), "cursor")
}

fn extract_roost_frame_turn_id_hex(frame: &[u8]) -> Option<String> {
    if frame.len() < 17 || !matches!(frame[0], 1 | 2) {
        return None;
    }
    Some(hex::encode(&frame[1..17]))
}

fn turn_header_is_incomplete(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_id_hex: &str,
) -> PortResult<bool> {
    let Some(data) = roost_query_optional(
        hub,
        workspace_id,
        room,
        RoostQuery::Header {
            turn_id: turn_id_hex.to_string(),
        },
    )?
    else {
        return Ok(false);
    };
    Ok(data.get("status").and_then(Value::as_str) == Some("incomplete"))
}

fn roost_read_index_in_room(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    table: &str,
    key: &[u8],
) -> PortResult<Option<Vec<u8>>> {
    let Some(data) = roost_query_optional(
        hub,
        workspace_id,
        room,
        RoostQuery::IndexRead {
            keys: vec![RoostIndexKey {
                table: table.to_string(),
                key_b64: STANDARD.encode(key),
            }],
        },
    )?
    else {
        return Ok(None);
    };
    let Some(values) = data.get("values_b64").and_then(Value::as_array) else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "missing values_b64 in roost IndexRead",
        ));
    };
    let Some(first) = values.first() else {
        return Ok(None);
    };
    if first.is_null() {
        return Ok(None);
    }
    let b64 = first.as_str().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Internal,
            "non-string value in roost IndexRead values_b64",
        )
    })?;
    STANDARD.decode(b64).map(Some).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("invalid roost index value base64: {err}"),
        )
    })
}

fn detect_and_update_pending_turns(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    frames: &[Vec<u8>],
) -> PortResult<bool> {
    let prev_raw = roost_read_index_in_room(
        hub,
        workspace_id,
        room,
        ROOST_PENDING_TURNS_INDEX_TABLE,
        ROOST_PENDING_TURNS_INDEX_KEY,
    )?;
    let prev_list: Vec<String> = prev_raw
        .as_deref()
        .and_then(|bytes| serde_json::from_slice::<Vec<String>>(bytes).ok())
        .unwrap_or_default();

    let mut candidates: BTreeSet<String> = prev_list.iter().cloned().collect();
    for frame in frames {
        if let Some(tid) = extract_roost_frame_turn_id_hex(frame) {
            candidates.insert(tid);
        }
    }

    let mut next_pending: Vec<String> = Vec::new();
    for tid in candidates {
        if turn_header_is_incomplete(hub, workspace_id, room, &tid)? {
            next_pending.push(tid);
        }
    }

    if next_pending != prev_list {
        hub.ensure_room(workspace_id, room, BTreeMap::new())?;
        let key_b64 = STANDARD.encode(ROOST_PENDING_TURNS_INDEX_KEY);
        let new_val_b64 = if next_pending.is_empty() {
            None
        } else {
            let bytes = serde_json::to_vec(&next_pending).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("encode pending roost turns: {err}"),
                )
            })?;
            Some(STANDARD.encode(bytes))
        };
        drop(hub.execute(ClientRequest::RoostCompareAndWriteIndex {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            expected: vec![RoostIndexEntry {
                table: ROOST_PENDING_TURNS_INDEX_TABLE.to_string(),
                key_b64: key_b64.clone(),
                value_b64: prev_raw.as_deref().map(|b| STANDARD.encode(b)),
            }],
            changes: vec![RoostIndexEntry {
                table: ROOST_PENDING_TURNS_INDEX_TABLE.to_string(),
                key_b64,
                value_b64: new_val_b64,
            }],
            event_keys: Vec::new(),
        })?);
    }

    if !next_pending.is_empty() {
        return Ok(true);
    }
    room_has_incomplete_turns(hub, workspace_id, room)
}

fn room_has_incomplete_turns(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> PortResult<bool> {
    const NIL_TURN_ID_HEX: &str = "00000000000000000000000000000000";
    if let Some(nil_data) = roost_query_optional(
        hub,
        workspace_id,
        room,
        RoostQuery::Header {
            turn_id: NIL_TURN_ID_HEX.to_string(),
        },
    )? && nil_data.get("status").and_then(Value::as_str) == Some("incomplete")
    {
        return Ok(true);
    }
    let mut after = NIL_TURN_ID_HEX.to_string();
    loop {
        let Some(data) = roost_query_optional(
            hub,
            workspace_id,
            room,
            RoostQuery::Headers {
                before: None,
                after: Some(after.clone()),
                limit: EVENTS_PAGE_LIMIT,
            },
        )?
        else {
            return Ok(false);
        };
        let Some(headers) = data.get("headers").and_then(Value::as_array) else {
            return Ok(false);
        };
        if headers.is_empty() {
            return Ok(false);
        }
        let mut last_turn_id = None;
        for item in headers {
            if item.get("status").and_then(Value::as_str) == Some("incomplete") {
                return Ok(true);
            }
            if let Some(tid) = item.get("turn_id").and_then(Value::as_str).or_else(|| {
                item.get("header")
                    .and_then(|h| h.get("turn_id"))
                    .and_then(Value::as_str)
            }) {
                last_turn_id = Some(tid.to_string());
            }
        }
        if headers.len() < EVENTS_PAGE_LIMIT {
            return Ok(false);
        }
        let Some(next_after) = last_turn_id else {
            return Ok(false);
        };
        if next_after == after {
            return Ok(false);
        }
        after = next_after;
    }
}

/// Fail-closed check: plaintext cloud Roost stream sync requires a plaintext workspace.
pub fn roost_is_plaintext_sync_allowed(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
) -> PortResult<bool> {
    let policy_plaintext = hub.encryption_policy(workspace_id) == EncryptionPolicy::Plaintext;
    let mode_plaintext = matches!(
        hub.workspace_security_mode(workspace_id),
        WorkspaceSecurityMode::Plaintext
    );
    Ok(policy_plaintext && mode_plaintext)
}

fn checked_workspace<'a>(
    hub: &LoroEngineHub,
    scope: lody_ports::RoostSyncScope<'a>,
) -> PortResult<&'a WorkspaceId> {
    use lody_ports::RoostSyncScope;
    match scope {
        RoostSyncScope::Plaintext(ws) if roost_is_plaintext_sync_allowed(hub, ws)? => Ok(ws),
        RoostSyncScope::Encrypted(ws)
            if hub.encryption_policy(ws) == EncryptionPolicy::Encrypted =>
        {
            let mount = hub.workspace_e2ee_lifecycle_state(ws);
            if mount.receiving_held || mount.installed_epochs.is_empty() {
                return Err(PortError::capability_unavailable(
                    "Roost workspace keys are unavailable",
                ));
            }
            Ok(ws)
        }
        _ => Err(PortError::capability_unavailable(
            "Roost transport does not match the mounted workspace",
        )),
    }
}

/// Reads an opaque cursor value from the Roost stream room's local index table.
pub fn roost_read_sync_index(
    hub: &LoroEngineHub,
    scope: lody_ports::RoostSyncScope<'_>,
    session_id: &str,
    table: &str,
    key: &[u8],
) -> PortResult<Option<Vec<u8>>> {
    let workspace_id = checked_workspace(hub, scope)?;
    let room = crate::session_loro::resolve_roost_active_room(hub, workspace_id, session_id)?;
    roost_read_index_in_room(hub, workspace_id, &room, table, key)
}

/// Atomically updates an opaque cursor value in the Roost stream room's local index table.
pub fn roost_cas_sync_index(
    hub: &LoroEngineHub,
    scope: lody_ports::RoostSyncScope<'_>,
    session_id: &str,
    table: &str,
    key: &[u8],
    expected: Option<&[u8]>,
    new_value: &[u8],
) -> PortResult<bool> {
    let workspace_id = checked_workspace(hub, scope)?;
    let room = crate::session_loro::resolve_roost_active_room(hub, workspace_id, session_id)?;
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let key_b64 = STANDARD.encode(key);
    let res = hub.execute(ClientRequest::RoostCompareAndWriteIndex {
        namespace: workspace_id.0.clone(),
        room,
        expected: vec![RoostIndexEntry {
            table: table.to_string(),
            key_b64: key_b64.clone(),
            value_b64: expected.map(|bytes| STANDARD.encode(bytes)),
        }],
        changes: vec![RoostIndexEntry {
            table: table.to_string(),
            key_b64,
            value_b64: Some(STANDARD.encode(new_value)),
        }],
        event_keys: Vec::new(),
    })?;
    match res {
        RpcResult::RoostIndexCas { committed, .. } => Ok(committed),
        other => Err(PortError::new(
            PortErrorKind::Internal,
            format!("unexpected RPC result for RoostCompareAndWriteIndex: {other:?}"),
        )),
    }
}

/// Exports unpushed `Origin::Local` Roost frames strictly above `after_cursor`, up to `max_bytes`.
///
/// Advances past `Origin::Remote` and index events so imported remote updates never echo back out.
pub fn roost_export_local_frames(
    hub: &LoroEngineHub,
    scope: lody_ports::RoostSyncScope<'_>,
    session_id: &str,
    after_cursor: u64,
    max_bytes: usize,
) -> PortResult<RoostExportFramesBatch> {
    let workspace_id = checked_workspace(hub, scope)?;
    let room = crate::session_loro::resolve_roost_active_room(hub, workspace_id, session_id)?;
    let moved = read_moved_in_cursor(hub, workspace_id, &room)?;
    export_frames(
        hub,
        workspace_id,
        &room,
        after_cursor,
        max_bytes,
        |cursor, origin| origin == "local" || cursor <= moved,
    )
}

/// Exports every frame above `after_cursor`, whoever wrote it.
pub(crate) fn roost_export_all_frames(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    session_id: &str,
    after_cursor: u64,
    max_bytes: usize,
) -> PortResult<RoostExportFramesBatch> {
    let room = crate::session_loro::resolve_roost_active_room(hub, workspace_id, session_id)?;
    export_frames(hub, workspace_id, &room, after_cursor, max_bytes, |_, _| {
        true
    })
}

/// Makes [`roost_export_local_frames`] upload the history the room has now, although it was
/// imported. A moved conversation exists nowhere else on the server.
pub(crate) fn roost_mark_history_as_local(
    hub: &LoroEngineHub,
    scope: lody_ports::RoostSyncScope<'_>,
    session_id: &str,
) -> PortResult<()> {
    let workspace_id = checked_workspace(hub, scope)?;
    let room = crate::session_loro::resolve_roost_active_room(hub, workspace_id, session_id)?;
    let head = roost_events_head_cursor(hub, workspace_id, &room)?;
    let current = roost_read_index_in_room(
        hub,
        workspace_id,
        &room,
        ROOST_MOVED_IN_INDEX_TABLE,
        ROOST_MOVED_IN_INDEX_KEY,
    )?;
    let written = roost_cas_sync_index(
        hub,
        scope,
        session_id,
        ROOST_MOVED_IN_INDEX_TABLE,
        ROOST_MOVED_IN_INDEX_KEY,
        current.as_deref(),
        head.to_string().as_bytes(),
    )?;
    if written {
        Ok(())
    } else {
        Err(PortError::retryable("roost history mark contention", None))
    }
}

fn read_moved_in_cursor(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> PortResult<u64> {
    let mark = roost_read_index_in_room(
        hub,
        workspace_id,
        room,
        ROOST_MOVED_IN_INDEX_TABLE,
        ROOST_MOVED_IN_INDEX_KEY,
    )?;
    Ok(mark
        .and_then(|raw| String::from_utf8(raw).ok())
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(0))
}

fn export_frames(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    after_cursor: u64,
    max_bytes: usize,
    include: impl Fn(u64, &str) -> bool,
) -> PortResult<RoostExportFramesBatch> {
    let mut scan_cursor = after_cursor;
    let mut last_committed_cursor = after_cursor;
    let mut frames = Vec::new();
    let mut batch_bytes = 0usize;

    loop {
        let Some(data) = roost_query_optional(
            hub,
            workspace_id,
            room,
            RoostQuery::Events {
                after: scan_cursor.to_string(),
                limit: EVENTS_PAGE_LIMIT,
            },
        )?
        else {
            return Ok(RoostExportFramesBatch {
                frames: Vec::new(),
                next_cursor: after_cursor,
                has_more: false,
            });
        };
        let events = data
            .get("events")
            .and_then(Value::as_array)
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing roost events array"))?;
        let page_next_cursor = parse_u64_field(data.get("next_cursor"), "next_cursor")?;
        let page_has_more = data
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        for ev in events {
            let ev_cursor = parse_u64_field(ev.get("cursor"), "event.cursor")?;
            let change = ev.get("change").ok_or_else(|| {
                PortError::new(PortErrorKind::Internal, "missing roost event change")
            })?;
            let kind = change.get("kind").and_then(Value::as_str).unwrap_or("");
            let origin = change.get("origin").and_then(Value::as_str).unwrap_or("");
            if kind == "changed" && include(ev_cursor, origin) {
                let turn_id = change
                    .get("turn_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::Internal, "missing roost event turn_id")
                    })?;
                let seq = parse_u64_field(change.get("seq"), "event.change.seq")?;
                let frame = export_single_update_frame(hub, workspace_id, room, turn_id, seq)?;
                let item_wire_bytes = 4usize.saturating_add(frame.len());
                if !frames.is_empty()
                    && max_bytes > 0
                    && batch_bytes.saturating_add(item_wire_bytes) > max_bytes
                {
                    return Ok(RoostExportFramesBatch {
                        frames,
                        next_cursor: last_committed_cursor,
                        has_more: true,
                    });
                }
                batch_bytes = batch_bytes.saturating_add(item_wire_bytes);
                frames.push(frame);
            }
            last_committed_cursor = ev_cursor;
        }

        scan_cursor = page_next_cursor.max(last_committed_cursor);
        last_committed_cursor = scan_cursor;
        if !frames.is_empty() || !page_has_more || events.is_empty() {
            return Ok(RoostExportFramesBatch {
                frames,
                next_cursor: last_committed_cursor,
                has_more: page_has_more && !events.is_empty(),
            });
        }
    }
}

/// Imports remote raw Roost frames into the active `RoostStream` room
/// (`{workspaceId}:sh:{sessionId}`, or legacy `session-{sessionId}` fallback without migration).
///
/// Uses `ImportRoomState { enqueue_outbox: false }` so imported updates emit `Origin::Remote`
/// events and are deduplicated idempotently by `loro-roost`.
pub fn roost_import_remote_frames(
    hub: &LoroEngineHub,
    scope: lody_ports::RoostSyncScope<'_>,
    session_id: &str,
    frames: &[Vec<u8>],
) -> PortResult<RoostImportFramesOutcome> {
    let workspace_id = checked_workspace(hub, scope)?;
    let room = crate::session_loro::resolve_roost_active_room(hub, workspace_id, session_id)?;
    if frames.is_empty() {
        let latest_cursor = roost_events_head_cursor(hub, workspace_id, &room)?;
        let has_pending_dependencies =
            detect_and_update_pending_turns(hub, workspace_id, &room, &[])?;
        return Ok(RoostImportFramesOutcome {
            changed: false,
            remote_changes_applied: false,
            has_pending_dependencies,
            latest_cursor,
        });
    }
    hub.ensure_room(workspace_id, &room, BTreeMap::new())?;
    let before_cursor = roost_events_head_cursor(hub, workspace_id, &room)?;

    let mut chunk: Vec<Vec<u8>> = Vec::new();
    let mut chunk_frames_bytes = 0usize;
    let flush_chunk = |batch: &mut Vec<Vec<u8>>| -> PortResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let rst1 = pack_rst1_frames(batch)?;
        batch.clear();
        drop(hub.execute(ClientRequest::ImportRoomState {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            snapshot_b64: None,
            updates_b64: vec![STANDARD.encode(&rst1)],
            enqueue_outbox: false,
            writer: None,
        })?);
        Ok(())
    };

    for frame in frames {
        if frame.len() > MAX_ROOST_FRAME_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "remote roost frame exceeds max frame size",
            ));
        }
        let encoded_entry_len = varint_len(frame.len() as u64).saturating_add(frame.len());
        let next_count = chunk.len() + 1;
        let next_total = RST1_MAGIC
            .len()
            .saturating_add(varint_len(next_count as u64))
            .saturating_add(chunk_frames_bytes)
            .saturating_add(encoded_entry_len);
        if !chunk.is_empty()
            && (next_count > MAX_ROOST_BATCH_UPDATES || next_total > MAX_ROOST_BATCH_BYTES)
        {
            flush_chunk(&mut chunk)?;
            chunk_frames_bytes = 0;
        }
        chunk_frames_bytes = chunk_frames_bytes.saturating_add(encoded_entry_len);
        chunk.push(frame.clone());
    }
    flush_chunk(&mut chunk)?;

    let after_cursor = roost_events_head_cursor(hub, workspace_id, &room)?;
    if after_cursor <= before_cursor {
        let has_pending_dependencies =
            detect_and_update_pending_turns(hub, workspace_id, &room, frames)?;
        return Ok(RoostImportFramesOutcome {
            changed: false,
            remote_changes_applied: false,
            has_pending_dependencies,
            latest_cursor: after_cursor,
        });
    }

    let mut scan_cursor = before_cursor;
    let mut remote_changes_applied = false;
    loop {
        let Some(data) = roost_query_optional(
            hub,
            workspace_id,
            &room,
            RoostQuery::Events {
                after: scan_cursor.to_string(),
                limit: EVENTS_PAGE_LIMIT,
            },
        )?
        else {
            break;
        };
        let events = data
            .get("events")
            .and_then(Value::as_array)
            .ok_or_else(|| PortError::new(PortErrorKind::Internal, "missing roost events array"))?;
        let page_next_cursor = parse_u64_field(data.get("next_cursor"), "next_cursor")?;
        let page_has_more = data
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        for ev in events {
            let change = ev.get("change").ok_or_else(|| {
                PortError::new(PortErrorKind::Internal, "missing roost event change")
            })?;
            let kind = change.get("kind").and_then(Value::as_str).unwrap_or("");
            let origin = change.get("origin").and_then(Value::as_str).unwrap_or("");
            if kind == "changed" && origin == "remote" {
                remote_changes_applied = true;
                break;
            }
        }
        if remote_changes_applied || !page_has_more || events.is_empty() {
            break;
        }
        scan_cursor = page_next_cursor;
    }

    let has_pending_dependencies =
        detect_and_update_pending_turns(hub, workspace_id, &room, frames)?;
    Ok(RoostImportFramesOutcome {
        changed: true,
        remote_changes_applied,
        has_pending_dependencies,
        latest_cursor: after_cursor,
    })
}
