use super::*;
use loro_repo_types::{RoostIndexEntry, RoostIndexKey};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

const IDX_META_TABLE: &str = "lody_rs_meta_v1";
const IDX_BIZ_TABLE: &str = "lody_rs_biz_v1";
const IDX_TURN_TABLE: &str = "lody_rs_turn_v1";
const IDX_STATE_TABLE: &str = "lody_rs_st_v1";
const IDX_PERM_TABLE: &str = "lody_rs_perm_v1";
const IDX_REPLY_TABLE: &str = "lody_rs_reply_v1";
const IDX_META_KEY: &[u8] = b"state";
const IDX_REPLY_META_KEY: &[u8] = b"__meta__";
const IDX_VERSION: u32 = 1;
const IDX_REPLY_VERSION: u32 = 1;
const EVENTS_PAGE_LIMIT: usize = 256;
const MAX_CAS_RETRIES: usize = 8;
const MAX_ATOMIC_INDEX_CHANGES: usize = 1001;

pub(super) enum IndexCatchupOutcome {
    Ready {
        meta: RsIndexMeta,
        expected_meta_bytes: Option<Vec<u8>>,
    },
    UseFullProjection,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct RsIndexMeta {
    pub(super) version: u32,
    pub(super) event_cursor: u64,
    pub(super) latest_sealed_id: Option<String>,
    pub(super) latest_sealed_hash: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct RsBizIndex {
    primary_turn_ids: Vec<String>,
    superseded_turn_ids: Vec<String>,
    used_segments: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
enum RsTurnKind {
    Primary,
    NonEnvelopePrimary,
    Other,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct RsTurnIndex {
    kind: RsTurnKind,
    business_id: Option<String>,
    sealed_hash: Option<String>,
    superseded: bool,
}

fn sha256_bytes(input: &[u8]) -> Vec<u8> {
    Sha256::digest(input).to_vec()
}

fn index_key(table: &str, key: &[u8]) -> RoostIndexKey {
    RoostIndexKey {
        table: table.to_string(),
        key_b64: STANDARD.encode(key),
    }
}

fn index_entry(table: &str, key: &[u8], value: Option<&[u8]>) -> RoostIndexEntry {
    RoostIndexEntry {
        table: table.to_string(),
        key_b64: STANDARD.encode(key),
        value_b64: value.map(|v| STANDARD.encode(v)),
    }
}

fn encode_json_bytes<T: Serialize>(value: &T) -> PortResult<Vec<u8>> {
    serde_json::to_vec(value).map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

fn decode_index_json<T: DeserializeOwned>(bytes: &[u8], table: &str) -> PortResult<T> {
    serde_json::from_slice(bytes).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("corrupt roost index entry in {table}: {e}"),
        )
    })
}

fn push_sorted_unique(vec: &mut Vec<String>, item: String) {
    if let Err(pos) = vec.binary_search(&item) {
        vec.insert(pos, item);
    }
}

fn index_read_batch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    keys: &[RoostIndexKey],
) -> PortResult<Vec<Option<Vec<u8>>>> {
    let mut out = Vec::with_capacity(keys.len());
    for chunk in keys.chunks(1001) {
        let Some(val) = roost_read_query(
            hub,
            workspace_id,
            room,
            RoostQuery::IndexRead {
                keys: chunk.to_vec(),
            },
        )?
        else {
            for _ in 0..chunk.len() {
                out.push(None);
            }
            continue;
        };
        let values = val
            .get("values_b64")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::Internal,
                    "roost index_read response missing values_b64",
                )
            })?;
        if values.len() != chunk.len() {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "roost index_read response length mismatch",
            ));
        }
        for item in values {
            match item.as_str() {
                Some(b64) => {
                    let bytes = STANDARD
                        .decode(b64)
                        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                    out.push(Some(bytes));
                }
                None => out.push(None),
            }
        }
    }
    Ok(out)
}

fn cas_index(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    expected: Vec<RoostIndexEntry>,
    changes: Vec<RoostIndexEntry>,
) -> PortResult<bool> {
    let res = hub.execute(ClientRequest::RoostCompareAndWriteIndex {
        namespace: workspace_id.0.clone(),
        room: room.clone(),
        expected,
        changes,
        event_keys: Vec::new(),
    })?;
    match res {
        RpcResult::RoostIndexCas { committed, .. } => Ok(committed),
        _ => Err(PortError::new(
            PortErrorKind::Internal,
            "unexpected rpc result for roost_compare_and_write_index",
        )),
    }
}

fn cas_index_single(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    expected_meta: &Option<Vec<u8>>,
    mut data_changes: Vec<RoostIndexEntry>,
    new_meta_bytes: &[u8],
) -> PortResult<bool> {
    if data_changes.len() + 1 > MAX_ATOMIC_INDEX_CHANGES {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "single atomic roost index CAS exceeds upstream batch limit",
        ));
    }
    let expected = vec![index_entry(
        IDX_META_TABLE,
        IDX_META_KEY,
        expected_meta.as_deref(),
    )];
    data_changes.push(index_entry(
        IDX_META_TABLE,
        IDX_META_KEY,
        Some(new_meta_bytes),
    ));
    cas_index(hub, workspace_id, room, expected, data_changes)
}

fn recompute_latest_sealed_primary(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    overlay_turns: &HashMap<String, RsTurnIndex>,
) -> PortResult<Option<(String, String)>> {
    let mut before: Option<String> = None;
    loop {
        let Some(snapshot) = roost_read_query(
            hub,
            workspace_id,
            room,
            RoostQuery::Headers {
                before: before.clone(),
                after: None,
                limit: 64,
            },
        )?
        else {
            return Ok(None);
        };
        let Some(headers) = snapshot.get("headers").and_then(Value::as_array) else {
            return Ok(None);
        };
        if headers.is_empty() {
            return Ok(None);
        }
        let mut turn_ids = Vec::with_capacity(headers.len());
        let mut sealed_hashes: HashMap<String, String> = HashMap::new();
        let mut last_id: Option<String> = None;
        for item in headers {
            let hdr = item.get("header").unwrap_or(item);
            let Some(tid) = hdr
                .get("turn_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            last_id = Some(tid.to_string());
            let sealed = hdr.get("sealed").and_then(Value::as_bool).unwrap_or(false);
            let verified = hdr
                .get("body_verified")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            if sealed
                && verified
                && let Some(hash) = hdr
                    .get("sealed_hash")
                    .and_then(Value::as_str)
                    .filter(|s| is_hex_bytes(s, 32))
            {
                sealed_hashes.insert(tid.to_string(), hash.to_string());
            }
            turn_ids.push(tid.to_string());
        }

        let mut missing_keys = Vec::new();
        let mut missing_ids = Vec::new();
        for tid in &turn_ids {
            if sealed_hashes.contains_key(tid) && !overlay_turns.contains_key(tid) {
                missing_keys.push(index_key(IDX_TURN_TABLE, tid.as_bytes()));
                missing_ids.push(tid.clone());
            }
        }
        let mut fetched_turns: HashMap<String, RsTurnIndex> = HashMap::new();
        if !missing_keys.is_empty() {
            let vals = index_read_batch(hub, workspace_id, room, &missing_keys)?;
            for (tid, val_opt) in missing_ids.into_iter().zip(vals) {
                if let Some(bytes) = val_opt {
                    let info = decode_index_json::<RsTurnIndex>(&bytes, IDX_TURN_TABLE)?;
                    fetched_turns.insert(tid, info);
                }
            }
        }

        for tid in &turn_ids {
            let Some(hash) = sealed_hashes.get(tid) else {
                continue;
            };
            let info = overlay_turns.get(tid).or_else(|| fetched_turns.get(tid));
            if let Some(meta) = info
                && matches!(
                    meta.kind,
                    RsTurnKind::Primary | RsTurnKind::NonEnvelopePrimary
                )
                && !meta.superseded
            {
                let chosen_hash = meta.sealed_hash.as_deref().unwrap_or(hash.as_str());
                return Ok(Some((tid.clone(), chosen_hash.to_string())));
            }
        }

        if headers.len() < 64 {
            return Ok(None);
        }
        match last_id {
            Some(next_before) if before.as_deref() != Some(next_before.as_str()) => {
                before = Some(next_before);
            }
            _ => return Ok(None),
        }
    }
}

fn load_biz_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    biz_ids: &HashSet<String>,
    biz_map: &mut HashMap<String, RsBizIndex>,
) -> PortResult<()> {
    let missing: Vec<String> = biz_ids
        .iter()
        .filter(|id| !biz_map.contains_key(*id))
        .cloned()
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    let keys: Vec<RoostIndexKey> = missing
        .iter()
        .map(|id| index_key(IDX_BIZ_TABLE, &sha256_bytes(id.as_bytes())))
        .collect();
    let vals = index_read_batch(hub, workspace_id, room, &keys)?;
    for (id, val_opt) in missing.into_iter().zip(vals) {
        let entry = match val_opt {
            Some(bytes) => decode_index_json::<RsBizIndex>(&bytes, IDX_BIZ_TABLE)?,
            None => RsBizIndex::default(),
        };
        biz_map.insert(id, entry);
    }
    Ok(())
}

fn load_turn_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_ids: &[String],
    turn_map: &mut HashMap<String, RsTurnIndex>,
) -> PortResult<()> {
    let missing: Vec<String> = turn_ids
        .iter()
        .filter(|id| !turn_map.contains_key(*id))
        .cloned()
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    let keys: Vec<RoostIndexKey> = missing
        .iter()
        .map(|id| index_key(IDX_TURN_TABLE, id.as_bytes()))
        .collect();
    let vals = index_read_batch(hub, workspace_id, room, &keys)?;
    for (id, val_opt) in missing.into_iter().zip(vals) {
        if let Some(bytes) = val_opt {
            let info = decode_index_json::<RsTurnIndex>(&bytes, IDX_TURN_TABLE)?;
            turn_map.insert(id, info);
        }
    }
    Ok(())
}

fn load_vec_entries(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    table: &str,
    ids: &HashSet<String>,
    hash_key: bool,
    map: &mut HashMap<String, Vec<String>>,
) -> PortResult<()> {
    let missing: Vec<String> = ids
        .iter()
        .filter(|id| !map.contains_key(*id))
        .cloned()
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    let keys: Vec<RoostIndexKey> = missing
        .iter()
        .map(|id| {
            if hash_key {
                index_key(table, &sha256_bytes(id.as_bytes()))
            } else {
                index_key(table, id.as_bytes())
            }
        })
        .collect();
    let vals = index_read_batch(hub, workspace_id, room, &keys)?;
    for (id, val_opt) in missing.into_iter().zip(vals) {
        let entry = match val_opt {
            Some(bytes) => decode_index_json::<Vec<String>>(&bytes, table)?,
            None => Vec::new(),
        };
        map.insert(id, entry);
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct RsReplyMeta {
    version: u32,
    event_cursor: u64,
}

fn assistant_user_turn_id(entry: &Value) -> Option<&str> {
    (entry.get("role").and_then(Value::as_str) == Some("assistant"))
        .then(|| entry.get("userTurnId").and_then(Value::as_str))
        .flatten()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn read_reply_meta(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> PortResult<Option<RsReplyMeta>> {
    let raw = index_read_batch(
        hub,
        workspace_id,
        room,
        &[index_key(IDX_REPLY_TABLE, IDX_REPLY_META_KEY)],
    )?
    .into_iter()
    .next()
    .flatten();
    match raw {
        Some(bytes) => Ok(serde_json::from_slice::<RsReplyMeta>(&bytes)
            .ok()
            .filter(|m| m.version == IDX_REPLY_VERSION)),
        None => Ok(None),
    }
}

fn decode_index_meta(raw: Option<Vec<u8>>) -> Option<(RsIndexMeta, Option<Vec<u8>>)> {
    match raw {
        Some(bytes) => {
            let parsed = serde_json::from_slice::<RsIndexMeta>(&bytes).ok()?;
            (parsed.version == IDX_VERSION).then_some((parsed, Some(bytes)))
        }
        None => Some((
            RsIndexMeta {
                version: IDX_VERSION,
                event_cursor: 0,
                latest_sealed_id: None,
                latest_sealed_hash: None,
            },
            None,
        )),
    }
}

fn events_page_contiguous(
    events: &[Value],
    from_cursor: u64,
    next_cursor: u64,
    has_more: bool,
    page_limit: usize,
) -> bool {
    let mut cursor = from_cursor;
    events.len() <= page_limit
        && events.iter().all(|event| {
            let Some(expected) = cursor.checked_add(1) else {
                return false;
            };
            cursor = expected;
            event
                .get("cursor")
                .and_then(|c| c.as_u64().or_else(|| c.as_str()?.parse().ok()))
                == Some(expected)
        })
        && cursor == next_cursor
        && (!events.is_empty() || !has_more)
}

pub(super) fn ensure_roost_index_caught_up(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
) -> PortResult<IndexCatchupOutcome> {
    for _attempt in 0..MAX_CAS_RETRIES {
        let raw_meta_opt = index_read_batch(
            hub,
            workspace_id,
            room,
            &[index_key(IDX_META_TABLE, IDX_META_KEY)],
        )?
        .into_iter()
        .next()
        .flatten();
        let Some((mut meta, mut expected_meta_bytes)) = decode_index_meta(raw_meta_opt) else {
            return Ok(IndexCatchupOutcome::UseFullProjection);
        };
        let reply_meta = read_reply_meta(hub, workspace_id, room)?;
        let mut reply_in_sync = match reply_meta.as_ref() {
            Some(rm) => rm.event_cursor == meta.event_cursor,
            None => meta.event_cursor == 0,
        };

        let mut page_limit = EVENTS_PAGE_LIMIT;
        loop {
            let Some(ev_val) = (match roost_read_query(
                hub,
                workspace_id,
                room,
                RoostQuery::Events {
                    after: meta.event_cursor.to_string(),
                    limit: page_limit,
                },
            ) {
                Ok(val) => val,
                Err(err) if err.kind == PortErrorKind::InvalidInput && meta.event_cursor > 0 => {
                    // Only query Changes on InvalidInput to confirm cursor-ahead-of-stream;
                    // normal gap-free catchup incurs no extra Changes read.
                    if roost_repair::read_room_event_cursor(hub, workspace_id, room)?
                        .is_some_and(|stream_cursor| meta.event_cursor > stream_cursor)
                    {
                        return Ok(IndexCatchupOutcome::UseFullProjection);
                    }
                    return Err(err);
                }
                Err(err) => return Err(err),
            }) else {
                return Ok(IndexCatchupOutcome::Ready {
                    meta,
                    expected_meta_bytes,
                });
            };
            let events = ev_val
                .get("events")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "roost events response missing events array",
                    )
                })?;
            let next_cursor = ev_val
                .get("next_cursor")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "roost events response missing valid next_cursor",
                    )
                })?;
            let has_more = ev_val
                .get("has_more")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            if !events_page_contiguous(events, meta.event_cursor, next_cursor, has_more, page_limit)
            {
                return Ok(IndexCatchupOutcome::UseFullProjection);
            }
            if events.is_empty() {
                return Ok(IndexCatchupOutcome::Ready {
                    meta,
                    expected_meta_bytes,
                });
            }

            let mut unique_turn_ids = Vec::new();
            let mut seen_turn_ids = HashSet::new();
            for item in events {
                if let Some(change) = item.get("change")
                    && change.get("kind").and_then(Value::as_str) == Some("changed")
                    && let Some(tid) = change.get("turn_id").and_then(Value::as_str)
                    && seen_turn_ids.insert(tid.to_string())
                {
                    unique_turn_ids.push(tid.to_string());
                }
            }

            let mut raw_turns = Vec::with_capacity(unique_turn_ids.len());
            if !unique_turn_ids.is_empty() {
                read_raw_turn_batch(hub, workspace_id, room, &unique_turn_ids, &mut raw_turns)?;
            }

            let mut turn_map: HashMap<String, RsTurnIndex> = HashMap::new();
            load_turn_entries(hub, workspace_id, room, &unique_turn_ids, &mut turn_map)?;

            let mut parsed_turns = Vec::with_capacity(raw_turns.len());
            let mut needed_biz: HashSet<String> = HashSet::new();
            let mut needed_state_primaries: HashSet<String> = HashSet::new();
            let mut needed_perm_assts: HashSet<String> = HashSet::new();
            let mut needed_reply_users: HashSet<String> = HashSet::new();
            let mut sup_targets_to_load: Vec<String> = Vec::new();

            for turn in raw_turns {
                let parsed = parse_lody_envelope(&turn);
                if let Ok(env_opt) = &parsed {
                    match env_opt {
                        Some(ParsedEnvelope::Supersession { supersedes }) => {
                            if turn.sealed && turn.body_verified {
                                sup_targets_to_load.extend(supersedes.iter().cloned());
                            }
                        }
                        Some(ParsedEnvelope::PermissionResponse { content, .. }) => {
                            if turn.sealed
                                && turn.body_verified
                                && let Some(obj) = content.as_object()
                                && let Some(asst_id) = obj
                                    .get("assistantBusinessId")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                            {
                                needed_perm_assts.insert(asst_id.to_string());
                            }
                        }
                        Some(ParsedEnvelope::Message {
                            business_id,
                            segment_id,
                            content,
                        }) => {
                            needed_biz.insert(business_id.clone());
                            if reply_in_sync
                                && is_primary_segment_id(segment_id)
                                && let Some(uid) = assistant_user_turn_id(content)
                            {
                                needed_reply_users.insert(uid.to_string());
                            }
                            if let Some((primary_hex, _, _)) = parse_state_segment_id(segment_id) {
                                needed_state_primaries.insert(primary_hex.to_string());
                            }
                        }
                        None => {
                            if let Ok(Some(cand)) =
                                classify_non_envelope_primary(turn.clone(), false)
                            {
                                if let Some(biz) = &cand.business_id {
                                    needed_biz.insert(biz.clone());
                                }
                                if reply_in_sync
                                    && let Some(uid) = assistant_user_turn_id(&cand.primary_entry)
                                {
                                    needed_reply_users.insert(uid.to_string());
                                }
                            }
                        }
                    }
                }
                parsed_turns.push((turn, parsed));
            }

            load_turn_entries(hub, workspace_id, room, &sup_targets_to_load, &mut turn_map)?;
            for target_tid in &sup_targets_to_load {
                if let Some(target_info) = turn_map.get(target_tid)
                    && let Some(biz) = &target_info.business_id
                {
                    needed_biz.insert(biz.clone());
                }
            }

            let mut biz_map: HashMap<String, RsBizIndex> = HashMap::new();
            let mut dirty_biz: HashSet<String> = HashSet::new();
            load_biz_entries(hub, workspace_id, room, &needed_biz, &mut biz_map)?;

            let mut state_map: HashMap<String, Vec<String>> = HashMap::new();
            let mut dirty_states: HashSet<String> = HashSet::new();
            load_vec_entries(
                hub,
                workspace_id,
                room,
                IDX_STATE_TABLE,
                &needed_state_primaries,
                false,
                &mut state_map,
            )?;

            let mut perm_map: HashMap<String, Vec<String>> = HashMap::new();
            let mut dirty_perms: HashSet<String> = HashSet::new();
            load_vec_entries(
                hub,
                workspace_id,
                room,
                IDX_PERM_TABLE,
                &needed_perm_assts,
                true,
                &mut perm_map,
            )?;

            let mut reply_map: HashMap<String, Vec<String>> = HashMap::new();
            let mut dirty_replies: HashSet<String> = HashSet::new();
            if reply_in_sync && !needed_reply_users.is_empty() {
                load_vec_entries(
                    hub,
                    workspace_id,
                    room,
                    IDX_REPLY_TABLE,
                    &needed_reply_users,
                    true,
                    &mut reply_map,
                )?;
            }

            let mut candidate_meta = meta.clone();
            let mut dirty_turns: HashSet<String> = HashSet::new();
            let mut need_recompute_sealed = false;

            for (turn, parsed) in parsed_turns {
                let prev_superseded = turn_map.get(&turn.turn_id).is_some_and(|t| t.superseded);
                let tid_key = turn.turn_id.clone();
                match parsed {
                    Ok(Some(ParsedEnvelope::Supersession { supersedes })) => {
                        turn_map.insert(
                            tid_key.clone(),
                            RsTurnIndex {
                                kind: RsTurnKind::Other,
                                business_id: None,
                                sealed_hash: turn.sealed_hash.clone(),
                                superseded: prev_superseded,
                            },
                        );
                        dirty_turns.insert(tid_key);
                        if turn.sealed && turn.body_verified {
                            for target_tid in supersedes {
                                if candidate_meta.latest_sealed_id.as_deref()
                                    == Some(target_tid.as_str())
                                {
                                    need_recompute_sealed = true;
                                }
                                let mut target_biz_opt = None;
                                if let Some(target_meta) = turn_map.get_mut(&target_tid) {
                                    if !target_meta.superseded {
                                        target_meta.superseded = true;
                                        dirty_turns.insert(target_tid.clone());
                                    }
                                    target_biz_opt = target_meta.business_id.clone();
                                }
                                if let Some(biz_id) = target_biz_opt
                                    && let Some(biz) = biz_map.get_mut(&biz_id)
                                {
                                    let before_len = biz.superseded_turn_ids.len();
                                    push_sorted_unique(
                                        &mut biz.superseded_turn_ids,
                                        target_tid.clone(),
                                    );
                                    if biz.superseded_turn_ids.len() != before_len {
                                        dirty_biz.insert(biz_id);
                                    }
                                }
                            }
                        }
                    }
                    Ok(Some(ParsedEnvelope::PermissionResponse { content, .. })) => {
                        turn_map.insert(
                            tid_key.clone(),
                            RsTurnIndex {
                                kind: RsTurnKind::Other,
                                business_id: None,
                                sealed_hash: turn.sealed_hash.clone(),
                                superseded: prev_superseded,
                            },
                        );
                        dirty_turns.insert(tid_key.clone());
                        if turn.sealed
                            && turn.body_verified
                            && let Some(obj) = content.as_object()
                            && let Some(asst_id) = obj
                                .get("assistantBusinessId")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            && let Some(outcome) = obj.get("outcome").filter(|v| v.is_object())
                            && !has_unsafe_proto_keys(outcome)
                            && outcome.get("outcome").and_then(Value::as_str).is_some()
                            && let Some(perms) = perm_map.get_mut(asst_id)
                        {
                            let before_len = perms.len();
                            push_sorted_unique(perms, tid_key);
                            if perms.len() != before_len {
                                dirty_perms.insert(asst_id.to_string());
                            }
                        }
                    }
                    Ok(Some(ParsedEnvelope::Message {
                        business_id,
                        segment_id,
                        content,
                    })) => {
                        if let Some(biz) = biz_map.get_mut(&business_id) {
                            let seg_before = biz.used_segments.len();
                            push_sorted_unique(&mut biz.used_segments, segment_id.clone());
                            if biz.used_segments.len() != seg_before {
                                dirty_biz.insert(business_id.clone());
                            }
                        }
                        if is_primary_segment_id(&segment_id) && content.is_object() {
                            let valid_seal = if turn.sealed && turn.body_verified {
                                turn.sealed_hash.clone()
                            } else {
                                None
                            };
                            let next_info = RsTurnIndex {
                                kind: RsTurnKind::Primary,
                                business_id: Some(business_id.clone()),
                                sealed_hash: valid_seal.clone(),
                                superseded: prev_superseded,
                            };
                            if turn_map.get(&tid_key) != Some(&next_info) {
                                turn_map.insert(tid_key.clone(), next_info);
                                dirty_turns.insert(tid_key.clone());
                            }
                            if let Some(biz) = biz_map.get_mut(&business_id) {
                                let before_len = biz.primary_turn_ids.len();
                                push_sorted_unique(&mut biz.primary_turn_ids, tid_key.clone());
                                if biz.primary_turn_ids.len() != before_len {
                                    dirty_biz.insert(business_id.clone());
                                }
                            }
                            if reply_in_sync
                                && let Some(uid) = assistant_user_turn_id(&content)
                                && let Some(replies) = reply_map.get_mut(uid)
                            {
                                let before_len = replies.len();
                                push_sorted_unique(replies, tid_key.clone());
                                if replies.len() != before_len {
                                    dirty_replies.insert(uid.to_string());
                                }
                            }
                            if !prev_superseded
                                && let Some(hash) = valid_seal
                                && candidate_meta
                                    .latest_sealed_id
                                    .as_deref()
                                    .is_none_or(|cur| tid_key.as_str() >= cur)
                            {
                                candidate_meta.latest_sealed_id = Some(tid_key);
                                candidate_meta.latest_sealed_hash = Some(hash);
                            }
                        } else if let Some((primary_hex, _, _)) =
                            parse_state_segment_id(&segment_id)
                        {
                            let next_info = RsTurnIndex {
                                kind: RsTurnKind::Other,
                                business_id: Some(business_id),
                                sealed_hash: turn.sealed_hash.clone(),
                                superseded: prev_superseded,
                            };
                            if turn_map.get(&tid_key) != Some(&next_info) {
                                turn_map.insert(tid_key.clone(), next_info);
                                dirty_turns.insert(tid_key.clone());
                            }
                            if let Some(states) = state_map.get_mut(primary_hex) {
                                let before_len = states.len();
                                push_sorted_unique(states, tid_key);
                                if states.len() != before_len {
                                    dirty_states.insert(primary_hex.to_string());
                                }
                            }
                        } else {
                            let next_info = RsTurnIndex {
                                kind: RsTurnKind::Other,
                                business_id: Some(business_id),
                                sealed_hash: turn.sealed_hash.clone(),
                                superseded: prev_superseded,
                            };
                            if turn_map.get(&tid_key) != Some(&next_info) {
                                turn_map.insert(tid_key.clone(), next_info);
                                dirty_turns.insert(tid_key);
                            }
                        }
                    }
                    Ok(None) => {
                        if let Ok(Some(cand)) = classify_non_envelope_primary(turn, false) {
                            let valid_seal = if cand.sealed {
                                cand.sealed_hash.clone()
                            } else {
                                None
                            };
                            let next_info = RsTurnIndex {
                                kind: RsTurnKind::NonEnvelopePrimary,
                                business_id: cand.business_id.clone(),
                                sealed_hash: valid_seal.clone(),
                                superseded: prev_superseded,
                            };
                            if turn_map.get(&tid_key) != Some(&next_info) {
                                turn_map.insert(tid_key.clone(), next_info);
                                dirty_turns.insert(tid_key.clone());
                            }
                            if let Some(biz_id) = cand.business_id
                                && let Some(biz) = biz_map.get_mut(&biz_id)
                            {
                                let before_len = biz.primary_turn_ids.len();
                                push_sorted_unique(&mut biz.primary_turn_ids, tid_key.clone());
                                if biz.primary_turn_ids.len() != before_len {
                                    dirty_biz.insert(biz_id);
                                }
                            }
                            if reply_in_sync
                                && let Some(uid) = assistant_user_turn_id(&cand.primary_entry)
                                && let Some(replies) = reply_map.get_mut(uid)
                            {
                                let before_len = replies.len();
                                push_sorted_unique(replies, tid_key.clone());
                                if replies.len() != before_len {
                                    dirty_replies.insert(uid.to_string());
                                }
                            }
                            if !prev_superseded
                                && let Some(hash) = valid_seal
                                && candidate_meta
                                    .latest_sealed_id
                                    .as_deref()
                                    .is_none_or(|cur| tid_key.as_str() >= cur)
                            {
                                candidate_meta.latest_sealed_id = Some(tid_key);
                                candidate_meta.latest_sealed_hash = Some(hash);
                            }
                        } else {
                            let next_info = RsTurnIndex {
                                kind: RsTurnKind::Other,
                                business_id: None,
                                sealed_hash: None,
                                superseded: prev_superseded,
                            };
                            if turn_map.get(&tid_key) != Some(&next_info) {
                                turn_map.insert(tid_key.clone(), next_info);
                                dirty_turns.insert(tid_key);
                            }
                        }
                    }
                    Err(_err) => {
                        let next_info = RsTurnIndex {
                            kind: RsTurnKind::Other,
                            business_id: None,
                            sealed_hash: None,
                            superseded: prev_superseded,
                        };
                        if turn_map.get(&tid_key) != Some(&next_info) {
                            turn_map.insert(tid_key.clone(), next_info);
                            dirty_turns.insert(tid_key);
                        }
                    }
                }
            }

            if need_recompute_sealed {
                match recompute_latest_sealed_primary(hub, workspace_id, room, &turn_map)? {
                    Some((id, hash)) => {
                        candidate_meta.latest_sealed_id = Some(id);
                        candidate_meta.latest_sealed_hash = Some(hash);
                    }
                    None => {
                        candidate_meta.latest_sealed_id = None;
                        candidate_meta.latest_sealed_hash = None;
                    }
                }
            }

            candidate_meta.event_cursor = next_cursor;
            let new_meta_bytes = encode_json_bytes(&candidate_meta)?;
            let mut changes = Vec::new();
            for tid in dirty_turns {
                if let Some(info) = turn_map.get(&tid) {
                    let bytes = encode_json_bytes(info)?;
                    changes.push(index_entry(IDX_TURN_TABLE, tid.as_bytes(), Some(&bytes)));
                }
            }
            for biz_id in dirty_biz {
                if let Some(biz) = biz_map.get(&biz_id) {
                    let bytes = encode_json_bytes(biz)?;
                    changes.push(index_entry(
                        IDX_BIZ_TABLE,
                        &sha256_bytes(biz_id.as_bytes()),
                        Some(&bytes),
                    ));
                }
            }
            for primary_hex in dirty_states {
                if let Some(states) = state_map.get(&primary_hex) {
                    let bytes = encode_json_bytes(states)?;
                    changes.push(index_entry(
                        IDX_STATE_TABLE,
                        primary_hex.as_bytes(),
                        Some(&bytes),
                    ));
                }
            }
            for asst_id in dirty_perms {
                if let Some(perms) = perm_map.get(&asst_id) {
                    let bytes = encode_json_bytes(perms)?;
                    changes.push(index_entry(
                        IDX_PERM_TABLE,
                        &sha256_bytes(asst_id.as_bytes()),
                        Some(&bytes),
                    ));
                }
            }
            let next_reply_meta = reply_in_sync.then_some(RsReplyMeta {
                version: IDX_REPLY_VERSION,
                event_cursor: next_cursor,
            });
            if let Some(rm) = &next_reply_meta {
                for uid in dirty_replies {
                    if let Some(replies) = reply_map.get(&uid) {
                        let bytes = encode_json_bytes(replies)?;
                        changes.push(index_entry(
                            IDX_REPLY_TABLE,
                            &sha256_bytes(uid.as_bytes()),
                            Some(&bytes),
                        ));
                    }
                }
                let rm_bytes = encode_json_bytes(rm)?;
                changes.push(index_entry(
                    IDX_REPLY_TABLE,
                    IDX_REPLY_META_KEY,
                    Some(&rm_bytes),
                ));
            }

            if changes.len() + 1 > MAX_ATOMIC_INDEX_CHANGES {
                if events.len() > 1 {
                    page_limit = (events.len() / 2).max(1);
                    continue;
                }
                return Ok(IndexCatchupOutcome::UseFullProjection);
            }

            let committed = cas_index_single(
                hub,
                workspace_id,
                room,
                &expected_meta_bytes,
                changes,
                &new_meta_bytes,
            )?;
            if !committed {
                break;
            }
            meta = candidate_meta;
            expected_meta_bytes = Some(new_meta_bytes);
            if next_reply_meta.is_some() {
                reply_in_sync = true;
            }
            page_limit = EVENTS_PAGE_LIMIT;
            if !has_more {
                return Ok(IndexCatchupOutcome::Ready {
                    meta,
                    expected_meta_bytes,
                });
            }
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "roost index catchup exceeded CAS retry limit",
    ))
}

pub(super) struct IndexedBusinessLookup {
    pub(super) existing: Option<ProjectedRoostEntry>,
    pub(super) used_segments: HashSet<String>,
    pub(super) biz_index: Option<RsBizIndex>,
}

pub(super) enum IndexedRpcTurnLookup {
    Completed,
    Found(Value),
    Missing,
    Fallback,
}

/// Semantically equivalent to `admission::rpc_turn_state`'s Roost history scan:
/// returns `Completed` when any non-superseded indexed assistant entry linked to
/// `entry_id` has `finished == true` or numeric `endedAt`, else `Found`/`Missing`
/// for `entry_id`, falling back to full scan when `lody_rs_reply_v1` is absent or
/// behind `meta.event_cursor` or any edge case leaves exactness uncertain.
pub(super) fn read_rpc_turn_lookup_indexed(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    entry_id: &str,
) -> PortResult<IndexedRpcTurnLookup> {
    let uid_key = sha256_bytes(entry_id.as_bytes());
    for _attempt in 0..MAX_POINT_READ_RETRIES {
        let IndexCatchupOutcome::Ready {
            meta,
            expected_meta_bytes,
        } = ensure_roost_index_caught_up(hub, workspace_id, room)?
        else {
            return Ok(IndexedRpcTurnLookup::Fallback);
        };
        let reply_meta = read_reply_meta(hub, workspace_id, room)?;
        let reply_in_sync = match reply_meta.as_ref() {
            Some(rm) => rm.event_cursor == meta.event_cursor,
            None => meta.event_cursor == 0,
        };
        if !reply_in_sync {
            return Ok(IndexedRpcTurnLookup::Fallback);
        }
        let reply_bytes = index_read_batch(
            hub,
            workspace_id,
            room,
            &[index_key(IDX_REPLY_TABLE, &uid_key)],
        )?
        .into_iter()
        .next()
        .flatten();
        if let Some(bytes) = reply_bytes {
            let Ok(reply_tids) = decode_index_json::<Vec<String>>(&bytes, IDX_REPLY_TABLE) else {
                return Ok(IndexedRpcTurnLookup::Fallback);
            };
            let mut turn_map = HashMap::new();
            let tid_set: HashSet<String> = reply_tids.iter().cloned().collect();
            load_turn_entries(hub, workspace_id, room, &reply_tids, &mut turn_map)?;
            let mut state_map = HashMap::new();
            load_vec_entries(
                hub,
                workspace_id,
                room,
                IDX_STATE_TABLE,
                &tid_set,
                false,
                &mut state_map,
            )?;
            for asst_tid in reply_tids {
                if turn_map.get(&asst_tid).is_some_and(|t| t.superseded) {
                    continue;
                }
                let states = state_map.remove(&asst_tid).unwrap_or_default();
                let Ok(Some(projected)) =
                    project_indexed_turns(hub, workspace_id, room, asst_tid, states, Vec::new())
                else {
                    return Ok(IndexedRpcTurnLookup::Fallback);
                };
                if projected.entry["role"] == "assistant"
                    && projected.entry["userTurnId"].as_str() == Some(entry_id)
                    && (projected.entry["finished"].as_bool() == Some(true)
                        || projected.entry["endedAt"].is_number())
                {
                    if index_cursor_unchanged(
                        hub,
                        workspace_id,
                        room,
                        &meta,
                        expected_meta_bytes.as_deref(),
                    )? {
                        return Ok(IndexedRpcTurnLookup::Completed);
                    }
                    break;
                }
            }
        }
        if !index_cursor_unchanged(
            hub,
            workspace_id,
            room,
            &meta,
            expected_meta_bytes.as_deref(),
        )? {
            continue;
        }
        return Ok(
            match read_raw_entry_indexed(hub, workspace_id, room, entry_id)? {
                IndexedRawEntry::Found(entry) => IndexedRpcTurnLookup::Found(entry),
                IndexedRawEntry::Missing => IndexedRpcTurnLookup::Missing,
                IndexedRawEntry::Fallback => IndexedRpcTurnLookup::Fallback,
            },
        );
    }
    Ok(IndexedRpcTurnLookup::Fallback)
}

pub(super) enum IndexedRawEntry {
    Found(Value),
    Missing,
    Fallback,
}

const MAX_POINT_READ_RETRIES: usize = 2;

fn index_cursor_unchanged(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    meta: &RsIndexMeta,
    expected_meta_bytes: Option<&[u8]>,
) -> PortResult<bool> {
    let current_meta = index_read_batch(
        hub,
        workspace_id,
        room,
        &[index_key(IDX_META_TABLE, IDX_META_KEY)],
    )?
    .into_iter()
    .next()
    .flatten();
    if current_meta.as_deref() != expected_meta_bytes {
        return Ok(false);
    }
    let Some(ev_val) = roost_read_query(
        hub,
        workspace_id,
        room,
        RoostQuery::Events {
            after: meta.event_cursor.to_string(),
            limit: 1,
        },
    )?
    else {
        return Ok(true);
    };
    let events = ev_val.get("events").and_then(Value::as_array);
    let next_cursor = ev_val
        .get("next_cursor")
        .and_then(Value::as_str)
        .and_then(|s| s.parse::<u64>().ok());
    let has_more = ev_val
        .get("has_more")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok(events.is_some_and(Vec::is_empty) && next_cursor == Some(meta.event_cursor) && !has_more)
}

/// Point-reads one projected raw entry by business ID using the caught-up index.
/// Falls back to a full projection whenever multiplicity, supersession, ordering,
/// legacy/corrupt records, or concurrent revisions leave exactness uncertain.
pub(super) fn read_raw_entry_indexed(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    entry_id: &str,
) -> PortResult<IndexedRawEntry> {
    let biz_key = sha256_bytes(entry_id.as_bytes());
    for _attempt in 0..MAX_POINT_READ_RETRIES {
        let IndexCatchupOutcome::Ready {
            meta,
            expected_meta_bytes,
        } = ensure_roost_index_caught_up(hub, workspace_id, room)?
        else {
            return Ok(IndexedRawEntry::Fallback);
        };
        let values = index_read_batch(
            hub,
            workspace_id,
            room,
            &[
                index_key(IDX_BIZ_TABLE, &biz_key),
                index_key(IDX_PERM_TABLE, &biz_key),
            ],
        )?;
        let Some(biz_bytes) = values.first().and_then(|v| v.as_ref()) else {
            if index_cursor_unchanged(
                hub,
                workspace_id,
                room,
                &meta,
                expected_meta_bytes.as_deref(),
            )? {
                return Ok(IndexedRawEntry::Missing);
            }
            continue;
        };
        let Ok(biz) = decode_index_json::<RsBizIndex>(biz_bytes, IDX_BIZ_TABLE) else {
            return Ok(IndexedRawEntry::Fallback);
        };
        if !biz.superseded_turn_ids.is_empty() {
            return Ok(IndexedRawEntry::Fallback);
        }
        let [primary_id] = biz.primary_turn_ids.as_slice() else {
            return Ok(IndexedRawEntry::Fallback);
        };
        let perm_turn_ids: Vec<String> = match values.get(1).and_then(|v| v.as_ref()) {
            Some(bytes) => match decode_index_json::<Vec<String>>(bytes, IDX_PERM_TABLE) {
                Ok(ids) => ids,
                Err(_) => return Ok(IndexedRawEntry::Fallback),
            },
            None => Vec::new(),
        };
        if perm_turn_ids.len() > 1 {
            return Ok(IndexedRawEntry::Fallback);
        }
        let state_turn_ids: Vec<String> = match index_read_batch(
            hub,
            workspace_id,
            room,
            &[index_key(IDX_STATE_TABLE, primary_id.as_bytes())],
        )?
        .into_iter()
        .next()
        .flatten()
        {
            Some(bytes) => match decode_index_json::<Vec<String>>(&bytes, IDX_STATE_TABLE) {
                Ok(ids) => ids,
                Err(_) => return Ok(IndexedRawEntry::Fallback),
            },
            None => Vec::new(),
        };
        if state_turn_ids.len() > 1 {
            return Ok(IndexedRawEntry::Fallback);
        }
        let Ok(found) = project_indexed_turns(
            hub,
            workspace_id,
            room,
            primary_id.clone(),
            state_turn_ids,
            perm_turn_ids,
        ) else {
            return Ok(IndexedRawEntry::Fallback);
        };
        if !index_cursor_unchanged(
            hub,
            workspace_id,
            room,
            &meta,
            expected_meta_bytes.as_deref(),
        )? {
            continue;
        }
        return match found {
            // Full projection overlays permission replies using the raw assistant ID
            // before normalizing it to the envelope's business ID. An index lookup
            // under only the latter cannot rule out replies for a different raw ID.
            Some(projected)
                if projected.uses_lody_envelope
                    && projected.entry.get("role").and_then(Value::as_str) == Some("assistant")
                    && projected
                        .primary_entry
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|raw_id| raw_id.trim() != entry_id) =>
            {
                Ok(IndexedRawEntry::Fallback)
            }
            Some(projected)
                if projected.entry.get("id").and_then(Value::as_str) == Some(entry_id) =>
            {
                Ok(IndexedRawEntry::Found(projected.entry))
            }
            _ => Ok(IndexedRawEntry::Fallback),
        };
    }
    Ok(IndexedRawEntry::Fallback)
}

pub(super) fn lookup_projected_by_business(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    business_id: &str,
) -> PortResult<(Option<ProjectedRoostEntry>, HashSet<String>)> {
    let found = lookup_indexed_business(hub, workspace_id, room, business_id)?;
    Ok((found.existing, found.used_segments))
}

pub(super) fn lookup_indexed_business(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    business_id: &str,
) -> PortResult<IndexedBusinessLookup> {
    let biz_key = sha256_bytes(business_id.as_bytes());
    let values = index_read_batch(
        hub,
        workspace_id,
        room,
        &[
            index_key(IDX_BIZ_TABLE, &biz_key),
            index_key(IDX_PERM_TABLE, &biz_key),
        ],
    )?;
    let Some(biz_bytes) = values.first().and_then(|v| v.as_ref()) else {
        return Ok(IndexedBusinessLookup {
            existing: None,
            used_segments: HashSet::new(),
            biz_index: None,
        });
    };
    let biz = decode_index_json::<RsBizIndex>(biz_bytes, IDX_BIZ_TABLE)?;
    let biz_snapshot = biz.clone();
    let used_segments: HashSet<String> = biz.used_segments.into_iter().collect();
    let superseded_set: HashSet<String> = biz.superseded_turn_ids.into_iter().collect();
    let active_primaries: Vec<String> = biz
        .primary_turn_ids
        .into_iter()
        .filter(|tid| !superseded_set.contains(tid))
        .collect();
    let Some(target_primary_id) = active_primaries.last().cloned() else {
        return Ok(IndexedBusinessLookup {
            existing: None,
            used_segments,
            biz_index: Some(biz_snapshot),
        });
    };

    let perm_turn_ids: Vec<String> = match values.get(1).and_then(|v| v.as_ref()) {
        Some(bytes) => decode_index_json::<Vec<String>>(bytes, IDX_PERM_TABLE)?,
        None => Vec::new(),
    };

    let state_turn_ids: Vec<String> = match index_read_batch(
        hub,
        workspace_id,
        room,
        &[index_key(IDX_STATE_TABLE, target_primary_id.as_bytes())],
    )?
    .into_iter()
    .next()
    .flatten()
    {
        Some(bytes) => decode_index_json::<Vec<String>>(&bytes, IDX_STATE_TABLE)?,
        None => Vec::new(),
    };

    let existing = project_indexed_turns(
        hub,
        workspace_id,
        room,
        target_primary_id,
        state_turn_ids,
        perm_turn_ids,
    )?;

    Ok(IndexedBusinessLookup {
        existing,
        used_segments,
        biz_index: Some(biz_snapshot),
    })
}

fn project_indexed_turns(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    target_primary_id: String,
    state_turn_ids: Vec<String>,
    perm_turn_ids: Vec<String>,
) -> PortResult<Option<ProjectedRoostEntry>> {
    let mut fetch_ids = Vec::with_capacity(1 + state_turn_ids.len() + perm_turn_ids.len());
    fetch_ids.push(target_primary_id.clone());
    fetch_ids.extend(state_turn_ids);
    fetch_ids.extend(perm_turn_ids);

    let mut raw_turns = Vec::with_capacity(fetch_ids.len());
    read_raw_turn_batch(hub, workspace_id, room, &fetch_ids, &mut raw_turns)?;

    let mut primary_cand: Option<PrimaryTurnCandidate> = None;
    let mut states: Vec<StateSegmentHandle> = Vec::new();
    let mut permission_responses: HashMap<(String, String), Value> = HashMap::new();

    for turn in raw_turns {
        let Ok(envelope_opt) = parse_lody_envelope(&turn) else {
            if turn.turn_id == target_primary_id {
                primary_cand = None;
            }
            continue;
        };
        match envelope_opt {
            Some(ParsedEnvelope::PermissionResponse {
                request_id,
                content,
            }) => {
                if !turn.sealed || !turn.body_verified {
                    continue;
                }
                if let Some(obj) = content.as_object()
                    && let Some(asst_id) = obj
                        .get("assistantBusinessId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    && let Some(outcome) = obj.get("outcome").filter(|v| v.is_object())
                    && !has_unsafe_proto_keys(outcome)
                    && outcome.get("outcome").and_then(Value::as_str).is_some()
                {
                    permission_responses
                        .entry((asst_id.to_string(), request_id))
                        .or_insert_with(|| outcome.clone());
                }
            }
            Some(ParsedEnvelope::Message {
                business_id: env_biz,
                segment_id,
                content,
            }) => {
                if turn.turn_id == target_primary_id
                    && is_primary_segment_id(&segment_id)
                    && content.is_object()
                {
                    primary_cand = Some(PrimaryTurnCandidate {
                        turn_id: turn.turn_id,
                        owner_hex: turn.owner_hex,
                        next_seq: turn.next_seq,
                        sealed: turn.sealed,
                        sealed_hash: turn.sealed_hash,
                        business_id: Some(env_biz),
                        uses_lody_envelope: true,
                        uses_raw_entry: false,
                        primary_entry: content,
                    });
                } else if let Some((primary_hex, _, _)) = parse_state_segment_id(&segment_id)
                    && primary_hex == target_primary_id
                {
                    states.push(StateSegmentHandle {
                        turn_id: turn.turn_id,
                        owner_hex: turn.owner_hex,
                        next_seq: turn.next_seq,
                        sealed: turn.sealed,
                        content,
                    });
                }
            }
            Some(ParsedEnvelope::Supersession { .. }) => {}
            None => {
                if turn.turn_id == target_primary_id
                    && let Ok(Some(cand)) = classify_non_envelope_primary(turn, false)
                {
                    primary_cand = Some(cand);
                }
            }
        }
    }

    let Some(primary) = primary_cand else {
        return Ok(None);
    };

    let latest_state = states.last().cloned();
    let projected_entry = project_roost_candidate(
        &primary,
        states.iter().rev().map(|s| &s.content),
        Some(&permission_responses),
    );

    Ok(Some(ProjectedRoostEntry {
        roost_turn_id: primary.turn_id,
        owner_hex: primary.owner_hex,
        next_seq: primary.next_seq,
        sealed: primary.sealed,
        sealed_hash: primary.sealed_hash,
        uses_lody_envelope: primary.uses_lody_envelope,
        uses_raw_entry: primary.uses_raw_entry,
        primary_entry: primary.primary_entry,
        latest_state,
        entry: projected_entry,
    }))
}

fn read_sealed_hash_for_turn(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    turn_id_hex: &str,
) -> PortResult<Option<String>> {
    let Some(val) = roost_read_query(
        hub,
        workspace_id,
        room,
        RoostQuery::Header {
            turn_id: turn_id_hex.to_string(),
        },
    )?
    else {
        return Ok(None);
    };
    Ok(val
        .pointer("/header/sealed_hash")
        .and_then(Value::as_str)
        .filter(|s| is_hex_bytes(s, 32))
        .map(ToOwned::to_owned))
}

fn resolve_parents_for_new_turn_indexed(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    meta: &RsIndexMeta,
    entry: &Value,
) -> PortResult<Vec<RoostParentRef>> {
    if entry.get("role").and_then(Value::as_str) == Some("assistant") {
        if let Some(user_turn_id) = entry
            .get("userTurnId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let (Some(user_primary), _) =
                lookup_projected_by_business(hub, workspace_id, room, user_turn_id)?
            && let Some(hash) = &user_primary.sealed_hash
        {
            return Ok(vec![RoostParentRef {
                id: user_primary.roost_turn_id,
                hash_hex: hash.clone(),
            }]);
        }
        return Ok(Vec::new());
    }
    if let (Some(id), Some(hash)) = (&meta.latest_sealed_id, &meta.latest_sealed_hash) {
        return Ok(vec![RoostParentRef {
            id: id.clone(),
            hash_hex: hash.clone(),
        }]);
    }
    Ok(Vec::new())
}

struct CreatedTurnFastPath<'a> {
    meta_before: &'a RsIndexMeta,
    expected_meta_bytes: &'a Option<Vec<u8>>,
    before_cursor: u64,
    through_cursor: u64,
    turn_id_hex: &'a str,
    business_id: Option<&'a str>,
    segment_id: Option<&'a str>,
    preloaded_biz: Option<Option<&'a RsBizIndex>>,
    kind: RsTurnKind,
    sealed: bool,
    assistant_reply_to: Option<&'a str>,
}

fn try_record_created_turn_fast_path(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    fast_path: CreatedTurnFastPath<'_>,
) -> PortResult<()> {
    let CreatedTurnFastPath {
        meta_before,
        expected_meta_bytes,
        before_cursor,
        through_cursor,
        turn_id_hex,
        business_id,
        segment_id,
        preloaded_biz,
        kind,
        sealed,
        assistant_reply_to,
    } = fast_path;
    if before_cursor != meta_before.event_cursor || through_cursor <= before_cursor {
        return Ok(());
    }
    let sealed_hash = if sealed {
        read_sealed_hash_for_turn(hub, workspace_id, room, turn_id_hex)?
    } else {
        None
    };

    let mut next_meta = meta_before.clone();
    next_meta.event_cursor = through_cursor;
    if let Some(hash) = &sealed_hash
        && next_meta
            .latest_sealed_id
            .as_deref()
            .is_none_or(|cur| turn_id_hex >= cur)
    {
        next_meta.latest_sealed_id = Some(turn_id_hex.to_string());
        next_meta.latest_sealed_hash = Some(hash.clone());
    }

    let turn_bytes = encode_json_bytes(&RsTurnIndex {
        kind,
        business_id: business_id.map(ToOwned::to_owned),
        sealed_hash,
        superseded: false,
    })?;
    let mut changes = vec![index_entry(
        IDX_TURN_TABLE,
        turn_id_hex.as_bytes(),
        Some(&turn_bytes),
    )];

    if let Some(biz_id) = business_id {
        let biz_key = sha256_bytes(biz_id.as_bytes());
        let mut biz = match preloaded_biz {
            Some(Some(cached)) => cached.clone(),
            Some(None) => RsBizIndex::default(),
            None => match index_read_batch(
                hub,
                workspace_id,
                room,
                &[index_key(IDX_BIZ_TABLE, &biz_key)],
            )?
            .into_iter()
            .next()
            .flatten()
            {
                Some(bytes) => decode_index_json::<RsBizIndex>(&bytes, IDX_BIZ_TABLE)?,
                None => RsBizIndex::default(),
            },
        };
        push_sorted_unique(&mut biz.primary_turn_ids, turn_id_hex.to_string());
        if let Some(seg) = segment_id {
            push_sorted_unique(&mut biz.used_segments, seg.to_string());
        }
        let biz_bytes = encode_json_bytes(&biz)?;
        changes.push(index_entry(IDX_BIZ_TABLE, &biz_key, Some(&biz_bytes)));
    }

    let reply_meta = read_reply_meta(hub, workspace_id, room)?;
    let reply_in_sync = match reply_meta.as_ref() {
        Some(rm) => rm.event_cursor == meta_before.event_cursor,
        None => meta_before.event_cursor == 0,
    };
    if reply_in_sync {
        if let Some(uid) = assistant_reply_to {
            let uid_key = sha256_bytes(uid.as_bytes());
            let mut replies: Vec<String> = match index_read_batch(
                hub,
                workspace_id,
                room,
                &[index_key(IDX_REPLY_TABLE, &uid_key)],
            )?
            .into_iter()
            .next()
            .flatten()
            {
                Some(bytes) => decode_index_json::<Vec<String>>(&bytes, IDX_REPLY_TABLE)?,
                None => Vec::new(),
            };
            push_sorted_unique(&mut replies, turn_id_hex.to_string());
            let reply_bytes = encode_json_bytes(&replies)?;
            changes.push(index_entry(IDX_REPLY_TABLE, &uid_key, Some(&reply_bytes)));
        }
        let next_rm_bytes = encode_json_bytes(&RsReplyMeta {
            version: IDX_REPLY_VERSION,
            event_cursor: through_cursor,
        })?;
        changes.push(index_entry(
            IDX_REPLY_TABLE,
            IDX_REPLY_META_KEY,
            Some(&next_rm_bytes),
        ));
    }

    let new_meta_bytes = encode_json_bytes(&next_meta)?;
    let _committed = cas_index_single(
        hub,
        workspace_id,
        room,
        expected_meta_bytes,
        changes,
        &new_meta_bytes,
    )?;
    Ok(())
}

pub(super) struct IndexedAppendState<'a> {
    pub(super) meta: &'a RsIndexMeta,
    pub(super) expected_meta_bytes: &'a Option<Vec<u8>>,
    pub(super) existing_opt: Option<ProjectedRoostEntry>,
    pub(super) used_segments: &'a HashSet<String>,
}

pub(super) fn append_indexed_entry(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    state: IndexedAppendState<'_>,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let writer = RoostRoomWriter {
        hub,
        workspace_id,
        room,
        owner_b64: hub.roost_owner_b64(),
    };
    append_indexed_entry_inner(writer, state, None, entry, seal, None)
}

pub(super) fn append_indexed_entry_with_preloaded_biz(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    state: IndexedAppendState<'_>,
    preloaded_biz: Option<Option<&RsBizIndex>>,
    entry: &Value,
    seal: bool,
) -> PortResult<RoostStoredEntry> {
    let writer = RoostRoomWriter {
        hub,
        workspace_id,
        room,
        owner_b64: hub.roost_owner_b64(),
    };
    append_indexed_entry_inner(writer, state, preloaded_biz, entry, seal, None)
}

#[cfg(test)]
pub(super) fn append_indexed_entry_with_interleave(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    room: &RoomKey,
    state: IndexedAppendState<'_>,
    entry: &Value,
    seal: bool,
    after_create: &mut dyn FnMut() -> PortResult<()>,
) -> PortResult<RoostStoredEntry> {
    let writer = RoostRoomWriter {
        hub,
        workspace_id,
        room,
        owner_b64: hub.roost_owner_b64(),
    };
    append_indexed_entry_inner(writer, state, None, entry, seal, Some(after_create))
}

fn append_indexed_entry_inner(
    writer: RoostRoomWriter<'_>,
    state: IndexedAppendState<'_>,
    preloaded_biz: Option<Option<&RsBizIndex>>,
    entry: &Value,
    seal: bool,
    after_create: Option<&mut dyn FnMut() -> PortResult<()>>,
) -> PortResult<RoostStoredEntry> {
    let IndexedAppendState {
        meta,
        expected_meta_bytes,
        existing_opt,
        used_segments,
    } = state;
    if !entry.is_object() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Roost turn entry must be a JSON object",
        ));
    }
    let local_owner_hex = roost_owner_hex(writer.owner_b64)?;
    let target_id = entry_business_id(entry);

    if let Some(tid) = target_id
        && let Some(existing) = existing_opt
    {
        if existing.entry == *entry {
            if seal
                && !existing.sealed
                && existing.latest_state.is_none()
                && existing.owner_hex == local_owner_hex
            {
                let (_next_seq, _sealed) = edit_existing_turn(
                    writer,
                    &existing.roost_turn_id,
                    existing.next_seq,
                    Vec::new(),
                    true,
                )?;
                return Ok(RoostStoredEntry {
                    roost_turn_id: existing.roost_turn_id,
                    entry: entry.clone(),
                });
            }
            return Ok(RoostStoredEntry {
                roost_turn_id: existing.roost_turn_id,
                entry: existing.entry,
            });
        }
        return Err(PortError::new(
            PortErrorKind::Conflict,
            format!("Roost turn '{tid}' already exists with different content"),
        ));
    }

    let parents = resolve_parents_for_new_turn_indexed(
        writer.hub,
        writer.workspace_id,
        writer.room,
        meta,
        entry,
    )?;
    let Some(business_id) = target_id else {
        let content_json = serde_json::to_string(&json!({ "rawEntry": entry }))
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let (turn_id_hex, next_seq, _batch_sealed, before_cursor, mut through_cursor) =
            execute_batch_with_cursor(
                writer.hub,
                writer.workspace_id,
                writer.room,
                writer.owner_b64,
                vec![RoostBatchWrite::Create {
                    parents,
                    content_json,
                }],
            )?;
        if let Some(hook) = after_create {
            hook()?;
        }
        let fast_path_contiguous = if seal {
            let (_next_seq, _sealed, seal_before, seal_through) =
                edit_existing_turn_with_cursor(writer, &turn_id_hex, next_seq, Vec::new(), true)?;
            let contiguous = seal_before == through_cursor;
            through_cursor = seal_through;
            contiguous
        } else {
            true
        };
        if fast_path_contiguous {
            try_record_created_turn_fast_path(
                writer.hub,
                writer.workspace_id,
                writer.room,
                CreatedTurnFastPath {
                    meta_before: meta,
                    expected_meta_bytes,
                    before_cursor,
                    through_cursor,
                    turn_id_hex: &turn_id_hex,
                    business_id: None,
                    segment_id: None,
                    preloaded_biz: None,
                    kind: RsTurnKind::NonEnvelopePrimary,
                    sealed: seal,
                    assistant_reply_to: assistant_user_turn_id(entry),
                },
            )?;
        }
        return Ok(RoostStoredEntry {
            roost_turn_id: turn_id_hex,
            entry: entry.clone(),
        });
    };

    let seg_opt = (!used_segments.is_empty()).then_some(used_segments);
    let segment_id = choose_primary_segment_id(seg_opt, business_id, entry);
    let (turn_id_hex, _next_seq, _sealed, before_cursor, through_cursor) =
        create_lody_turn_with_cursor(writer, business_id, &segment_id, parents, entry, seal)?;
    try_record_created_turn_fast_path(
        writer.hub,
        writer.workspace_id,
        writer.room,
        CreatedTurnFastPath {
            meta_before: meta,
            expected_meta_bytes,
            before_cursor,
            through_cursor,
            turn_id_hex: &turn_id_hex,
            business_id: Some(business_id),
            segment_id: Some(&segment_id),
            preloaded_biz,
            kind: RsTurnKind::Primary,
            sealed: seal,
            assistant_reply_to: assistant_user_turn_id(entry),
        },
    )?;
    Ok(RoostStoredEntry {
        roost_turn_id: turn_id_hex,
        entry: entry.clone(),
    })
}

#[cfg(test)]
mod point_read_tests {
    use super::*;

    fn full_find(hub: &LoroEngineHub, ws: &WorkspaceId, sid: &str, id: &str) -> Option<Value> {
        roost_read_raw_entries(hub, ws, sid)
            .expect("full read")
            .into_iter()
            .rev()
            .find(|e| e.get("id").and_then(Value::as_str) == Some(id))
    }

    #[test]
    fn point_read_preserves_permission_outcomes_before_envelope_id_normalization() {
        let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-permission".into()));
        let ws = WorkspaceId("lw_permission".into());
        let owner = hub.roost_owner_b64();
        let segment = format!("response:{}", roost_owner_hex(owner).expect("owner"));
        for (sid, raw_id) in [("ordinary", "a-public"), ("legacy", "a-original")] {
            let room = canonical_roost_room(&ws, sid).expect("room");
            hub.ensure_room(&ws, &room, BTreeMap::new())
                .expect("create room");
            let assistant = json!({
                "id": raw_id,
                "role": "assistant",
                "userTurnId": "u-1",
                "items": [{
                    "type": "tool_call",
                    "toolCallId": "tool-1",
                    "permissionRequest": { "requestId": "request-1" }
                }]
            });
            create_lody_turn(
                RoostRoomWriter {
                    hub: &hub,
                    workspace_id: &ws,
                    room: &room,
                    owner_b64: owner,
                },
                "a-public",
                "primary",
                Vec::new(),
                &assistant,
                true,
            )
            .expect("assistant");
            let outcome = json!({ "outcome": "cancelled" });
            let response = json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "permission_response",
                    "businessId": "request-1",
                    "segmentId": segment
                },
                "content": { "assistantBusinessId": raw_id, "outcome": outcome },
                "attachments": []
            });
            let key = lody_message_binding_key_b64("permission_response", "request-1", &segment);
            execute_batch(
                &hub,
                &ws,
                &room,
                owner,
                vec![
                    RoostBatchWrite::CreateOnce {
                        key_b64: key.clone(),
                        parents: Vec::new(),
                        content_json: response.to_string(),
                    },
                    RoostBatchWrite::SealOnce {
                        key_b64: key,
                        expected_next_seq: 1,
                    },
                ],
            )
            .expect("sealed permission response");
            let full = full_find(&hub, &ws, sid, "a-public").expect("normalized assistant");
            assert_eq!(full["items"][0]["permissionRequest"]["outcome"], outcome);
            assert_eq!(
                roost_read_raw_entry(&hub, &ws, sid, "a-public").expect("point read"),
                Some(full),
                "raw assistant id {raw_id}"
            );
            if raw_id == "a-public" {
                assert!(matches!(
                    read_raw_entry_indexed(&hub, &ws, &room, "a-public").expect("hot lookup"),
                    IndexedRawEntry::Found(_)
                ));
            }
        }
    }

    #[test]
    fn point_read_matches_full_scan_and_uses_index_for_hot_paths() {
        let hub = LoroEngineHub::in_memory(lody_ports::MachineId("m-point".into()));
        let ws = WorkspaceId("lw_point".into());
        let sid = "sess-point";
        let room = canonical_roost_room(&ws, sid).expect("room");

        // Missing room returns Missing without scanning or creating storage.
        assert!(matches!(
            read_raw_entry_indexed(&hub, &ws, &room, "absent").expect("missing room"),
            IndexedRawEntry::Missing
        ));
        assert_eq!(
            roost_read_raw_entry(&hub, &ws, sid, "absent").expect("entry"),
            None
        );

        // Standard envelope entry: hot hit returns Found (not Fallback).
        let u1 = json!({"id":"u-1","role":"user","status":"pending","text":"first"});
        roost_append_raw_entry(&hub, &ws, sid, &u1).expect("append u1");
        let got = read_raw_entry_indexed(&hub, &ws, &room, "u-1").expect("indexed u1");
        assert!(matches!(got, IndexedRawEntry::Found(_)));
        assert_eq!(
            roost_read_raw_entry(&hub, &ws, sid, "u-1").expect("entry u1"),
            full_find(&hub, &ws, sid, "u-1")
        );

        // Live-room confirmed miss returns Missing (not Fallback).
        assert!(matches!(
            read_raw_entry_indexed(&hub, &ws, &room, "absent").expect("indexed absent"),
            IndexedRawEntry::Missing
        ));
        assert_eq!(
            roost_read_raw_entry(&hub, &ws, sid, "absent").expect("entry absent"),
            None
        );

        // Non-envelope legacy entry written directly is indexed and matches full scan.
        let legacy = json!({"id":"legacy-1","role":"user","text":"legacy"});
        let content_json = serde_json::to_string(&json!({ "rawEntry": legacy })).expect("json");
        execute_batch_with_cursor(
            &hub,
            &ws,
            &room,
            hub.roost_owner_b64(),
            vec![RoostBatchWrite::Create {
                parents: Vec::new(),
                content_json,
            }],
        )
        .expect("legacy write");
        assert!(matches!(
            read_raw_entry_indexed(&hub, &ws, &room, "legacy-1").expect("indexed legacy"),
            IndexedRawEntry::Found(_)
        ));
        assert_eq!(
            roost_read_raw_entry(&hub, &ws, sid, "legacy-1").expect("entry legacy"),
            full_find(&hub, &ws, sid, "legacy-1")
        );

        // Multi-generation state updates match full scan (Fallback when state_len > 1).
        let state_v1 = json!({"id":"u-state","role":"user","status":"pending","text":"s"});
        let state_v2 = json!({"id":"u-state","role":"user","status":"running","text":"s"});
        let state_v3 = json!({"id":"u-state","role":"user","status":"done","text":"s"});
        roost_append_raw_entry_with_seal(&hub, &ws, sid, &state_v1, true).expect("state v1");
        roost_upsert_raw_entry_with_seal(&hub, &ws, sid, &state_v2, true).expect("state v2");
        roost_upsert_raw_entry_with_seal(&hub, &ws, sid, &state_v3, true).expect("state v3");
        assert!(matches!(
            read_raw_entry_indexed(&hub, &ws, &room, "u-state").expect("indexed multi-state"),
            IndexedRawEntry::Fallback
        ));
        assert_eq!(
            roost_read_raw_entry(&hub, &ws, sid, "u-state").expect("entry state"),
            full_find(&hub, &ws, sid, "u-state")
        );

        // Duplicate primaries fall back and return the exact latest copy.
        let dup_1 = json!({"id":"u-dup","role":"user","text":"old"});
        let dup_2 = json!({"id":"u-dup","role":"user","text":"new"});
        let owner_b64 = hub.roost_owner_b64().to_string();
        for payload in [dup_1, dup_2] {
            let env = build_lody_message_envelope("u-dup", "primary", &payload);
            execute_batch_with_cursor(
                &hub,
                &ws,
                &room,
                &owner_b64,
                vec![RoostBatchWrite::Create {
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&env).expect("env json"),
                }],
            )
            .expect("dup write");
        }
        assert!(matches!(
            read_raw_entry_indexed(&hub, &ws, &room, "u-dup").expect("indexed dup"),
            IndexedRawEntry::Fallback
        ));
        assert_eq!(
            roost_read_raw_entry(&hub, &ws, sid, "u-dup").expect("entry dup"),
            full_find(&hub, &ws, sid, "u-dup")
        );
        assert_eq!(
            roost_read_raw_entry(&hub, &ws, sid, "").expect("empty id"),
            full_find(&hub, &ws, sid, "")
        );
    }

    #[test]
    fn index_meta_decode_and_events_contiguity_fall_back_on_corruption_or_gaps() {
        let valid = encode_json_bytes(&RsIndexMeta {
            version: IDX_VERSION,
            event_cursor: 7,
            latest_sealed_id: None,
            latest_sealed_hash: None,
        })
        .expect("encode valid meta");
        let future = encode_json_bytes(&RsIndexMeta {
            version: IDX_VERSION + 1,
            event_cursor: 7,
            latest_sealed_id: None,
            latest_sealed_hash: None,
        })
        .expect("encode future meta");
        assert_eq!(decode_index_meta(None).expect("empty").0.event_cursor, 0);
        assert_eq!(
            decode_index_meta(Some(valid))
                .expect("valid")
                .0
                .event_cursor,
            7
        );
        assert!(decode_index_meta(Some(future)).is_none());
        assert!(decode_index_meta(Some(b"{not-json".to_vec())).is_none());

        let page = [json!({"cursor": "4"}), json!({"cursor": 5})];
        assert!(events_page_contiguous(&page, 3, 5, true, 2));
        assert!(events_page_contiguous(&[], 5, 5, false, 2));
        assert!(!events_page_contiguous(&[], 5, 5, true, 2));
        assert!(!events_page_contiguous(&[], 5, 6, false, 2));
        assert!(!events_page_contiguous(&page, 2, 5, false, 2));
        assert!(!events_page_contiguous(&page, 3, 6, false, 2));
        assert!(!events_page_contiguous(&page, 3, 5, false, 1));
        assert!(!events_page_contiguous(
            &[json!({"cursor": 0})],
            u64::MAX,
            0,
            false,
            1
        ));
    }
    fn read_meta_bytes(hub: &LoroEngineHub, ws: &WorkspaceId, room: &RoomKey) -> Option<Vec<u8>> {
        index_read_batch(hub, ws, room, &[index_key(IDX_META_TABLE, IDX_META_KEY)])
            .expect("read meta")
            .into_iter()
            .next()
            .flatten()
    }

    #[test]
    fn bad_or_oversized_meta_uses_full_projection_without_overwriting_meta() {
        for case in ["corrupt", "future_version", "oversized_cursor"] {
            let dir = tempfile::tempdir().expect("tempdir");
            let mid = lody_ports::MachineId(format!("m-meta-{case}"));
            let hub = LoroEngineHub::open_dir(dir.path(), mid.clone()).expect("open hub");
            let ws = WorkspaceId(format!("lw_meta_{case}"));
            let sid = "sess-meta";
            let room = canonical_roost_room(&ws, sid).expect("room");

            let u1 = json!({"id":"u-1","role":"user","status":"done","text":"first"});
            let u2 = json!({"id":"u-2","role":"user","status":"done","text":"second"});
            roost_append_raw_entry(&hub, &ws, sid, &u1).expect("append u1");
            roost_append_raw_entry(&hub, &ws, sid, &u2).expect("append u2");

            // Healthy baseline still uses the caught-up index.
            assert!(
                matches!(
                    ensure_roost_index_caught_up(&hub, &ws, &room).expect("healthy catchup"),
                    IndexCatchupOutcome::Ready { .. }
                ),
                "{case}: healthy room should be Ready"
            );
            assert!(
                matches!(
                    read_raw_entry_indexed(&hub, &ws, &room, "u-1").expect("healthy lookup"),
                    IndexedRawEntry::Found(_)
                ),
                "{case}: healthy room should hit index"
            );

            let u1_key = sha256_bytes(b"u-1");
            let dirty_key = sha256_bytes(b"dirty-biz");
            let initial = index_read_batch(
                &hub,
                &ws,
                &room,
                &[
                    index_key(IDX_META_TABLE, IDX_META_KEY),
                    index_key(IDX_BIZ_TABLE, &u1_key),
                    index_key(IDX_BIZ_TABLE, &dirty_key),
                ],
            )
            .expect("read initial index");
            let initial_meta = initial[0].clone().expect("healthy meta");
            let u1_biz = initial[1].clone().expect("healthy u1 biz");
            assert!(initial[2].is_none(), "{case}: dirty key starts absent");

            let parsed_meta: RsIndexMeta =
                serde_json::from_slice(&initial_meta).expect("decode healthy meta");
            let bad_meta = match case {
                "corrupt" => b"{corrupt-meta".to_vec(),
                "future_version" => encode_json_bytes(&RsIndexMeta {
                    version: IDX_VERSION + 1,
                    event_cursor: 0,
                    latest_sealed_id: None,
                    latest_sealed_hash: None,
                })
                .expect("encode future meta"),
                "oversized_cursor" => encode_json_bytes(&RsIndexMeta {
                    version: IDX_VERSION,
                    event_cursor: parsed_meta.event_cursor.saturating_add(100),
                    latest_sealed_id: parsed_meta.latest_sealed_id.clone(),
                    latest_sealed_hash: parsed_meta.latest_sealed_hash.clone(),
                })
                .expect("encode oversized meta"),
                _ => unreachable!(),
            };

            // Atomically poison meta, drop u-1's biz row (catches false Missing),
            // and inject a dirty biz row pointing at u-1's real turn.
            let poisoned = cas_index(
                &hub,
                &ws,
                &room,
                vec![
                    index_entry(IDX_META_TABLE, IDX_META_KEY, Some(&initial_meta)),
                    index_entry(IDX_BIZ_TABLE, &u1_key, Some(&u1_biz)),
                    index_entry(IDX_BIZ_TABLE, &dirty_key, None),
                ],
                vec![
                    index_entry(IDX_META_TABLE, IDX_META_KEY, Some(&bad_meta)),
                    index_entry(IDX_BIZ_TABLE, &u1_key, None),
                    index_entry(IDX_BIZ_TABLE, &dirty_key, Some(&u1_biz)),
                ],
            )
            .expect("poison index");
            assert!(poisoned, "{case}: poison CAS must commit");

            let assert_full_projection = |h: &LoroEngineHub, phase: &str, ids: &[&str]| {
                assert!(
                    matches!(
                        ensure_roost_index_caught_up(h, &ws, &room).expect("catchup"),
                        IndexCatchupOutcome::UseFullProjection
                    ),
                    "{case} ({phase}): must fall back to UseFullProjection"
                );
                for id in ids {
                    assert!(
                        matches!(
                            read_raw_entry_indexed(h, &ws, &room, id).expect("indexed read"),
                            IndexedRawEntry::Fallback
                        ),
                        "{case} ({phase}): indexed read for {id} must return Fallback"
                    );
                    assert_eq!(
                        roost_read_raw_entry(h, &ws, sid, id).expect("point read"),
                        full_find(h, &ws, sid, id),
                        "{case} ({phase}): point read mismatch for {id}"
                    );
                }
                assert_eq!(
                    read_meta_bytes(h, &ws, &room),
                    Some(bad_meta.clone()),
                    "{case} ({phase}): meta bytes must not be overwritten"
                );
            };

            assert_full_projection(
                &hub,
                "before_append",
                &["u-1", "u-2", "dirty-biz", "absent"],
            );
            assert!(
                roost_read_raw_entry(&hub, &ws, sid, "u-1")
                    .expect("u1 present")
                    .is_some(),
                "{case}: u-1 must stay visible"
            );
            assert!(
                roost_read_raw_entry(&hub, &ws, sid, "dirty-biz")
                    .expect("dirty absent")
                    .is_none(),
                "{case}: dirty-biz must not resolve"
            );

            let u_new = json!({"id":"u-new","role":"user","status":"done","text":"after-poison"});
            roost_append_raw_entry(&hub, &ws, sid, &u_new).expect("append u-new");
            assert_full_projection(
                &hub,
                "after_append",
                &["u-1", "u-2", "u-new", "dirty-biz", "absent"],
            );

            drop(hub);
            let reopened = LoroEngineHub::open_dir(dir.path(), mid).expect("reopen hub");
            assert_full_projection(
                &reopened,
                "after_reopen",
                &["u-1", "u-2", "u-new", "dirty-biz", "absent"],
            );
            assert!(
                roost_read_raw_entry(&reopened, &ws, sid, "u-new")
                    .expect("u-new after reopen")
                    .is_some(),
                "{case}: u-new must persist across reopen"
            );
        }
    }

    #[test]
    fn rpc_turn_lookup_indexed_tracks_user_and_completed_assistant_replies() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = lody_ports::MachineId("m-rpc-idx".to_owned());
        let ws = WorkspaceId("ws-rpc-idx".to_owned());
        let sid = "s-rpc-idx";
        let hub = LoroEngineHub::open_dir(dir.path(), mid.clone()).expect("open hub");
        let room = canonical_roost_room(&ws, sid).expect("room");

        let u1 = json!({"id":"u-1","role":"user","status":"pending","text":"first"});
        roost_append_raw_entry_with_seal(&hub, &ws, sid, &u1, true).expect("u1");
        assert!(matches!(
            read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-1").expect("lookup u1"),
            IndexedRpcTurnLookup::Found(ref e) if e["id"] == "u-1"
        ));
        assert!(matches!(
            read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-missing").expect("lookup missing"),
            IndexedRpcTurnLookup::Missing
        ));

        // Assistant reply without finished/endedAt must not mark u-1 Completed.
        let a1_pending = json!({"id":"a-1","role":"assistant","userTurnId":"u-1","text":"working"});
        roost_append_raw_entry_with_seal(&hub, &ws, sid, &a1_pending, true).expect("a1 pending");
        assert!(matches!(
            read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-1").expect("lookup u1 still open"),
            IndexedRpcTurnLookup::Found(_)
        ));

        // Updating a-1 with finished=true marks u-1 Completed via reply index.
        let a1_done =
            json!({"id":"a-1","role":"assistant","userTurnId":"u-1","finished":true,"text":"done"});
        roost_upsert_raw_entry_with_seal(&hub, &ws, sid, &a1_done, true).expect("a1 done");
        assert!(matches!(
            read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-1").expect("lookup u1 completed"),
            IndexedRpcTurnLookup::Completed
        ));

        // Second user turn after reply stays Found, proving reply index stays in lockstep.
        let u2 = json!({"id":"u-2","role":"user","status":"pending","text":"second"});
        roost_append_raw_entry_with_seal(&hub, &ws, sid, &u2, true).expect("u2");
        assert!(matches!(
            read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-2").expect("lookup u2"),
            IndexedRpcTurnLookup::Found(ref e) if e["id"] == "u-2"
        ));

        // Stale reply metadata falls back cleanly instead of returning a wrong Missing.
        let stale_rm = encode_json_bytes(&RsReplyMeta {
            version: IDX_REPLY_VERSION,
            event_cursor: 0,
        })
        .expect("rm bytes");
        cas_index(
            &hub,
            &ws,
            &room,
            Vec::new(),
            vec![index_entry(
                IDX_REPLY_TABLE,
                IDX_REPLY_META_KEY,
                Some(&stale_rm),
            )],
        )
        .expect("write stale reply meta");
        assert!(matches!(
            read_rpc_turn_lookup_indexed(&hub, &ws, &room, "u-2").expect("stale fallback"),
            IndexedRpcTurnLookup::Fallback
        ));
    }
}
