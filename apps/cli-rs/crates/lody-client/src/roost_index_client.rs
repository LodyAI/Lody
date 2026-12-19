//! 7-table local per-room client Roost index (`REQ-E2EE-19..22`) built exclusively on
//! `loro-repo-client` (`RoostHandle`) with zero `rusqlite` or `loro-repo-engine` dependency.
//!
//! Tables (stored in the room's non-replicated SQLite `roost_index` key-value space,
//! automatically wiped on `drop_namespace`):
//! - `lody_mc_meta_v1`: index schema version, encrypted mode, event cursor, rebuild guard
//! - `lody_mc_biz_v1`: `sha256(business_id)` -> `{ business_id, primary_turn_ids, superseded_turn_ids, used_segments }`
//! - `lody_mc_turn_v1`: `turn_id_hex` -> `{ kind, business_id, role, user_turn_id, abandoned, superseded, sealed, owner_hex }`
//! - `lody_mc_st_v1`: `primary_turn_id_hex` -> sorted unique `state:*` turn IDs
//! - `lody_mc_perm_v1`: `sha256(assistant_business_id)` -> sorted unique `permission_response` turn IDs
//! - `lody_mc_reply_v1`: `sha256(user_business_id)` -> sorted unique assistant primary turn IDs
//! - `lody_mc_supp_v1`: local non-derived suppression & burned-primary records (`supp:<turn_id>` / `burn:<sha256(logical_id)>`);
//!   NEVER cleared when the 5 derived tables are rebuilt on cursor reset.

use std::collections::{HashMap, HashSet};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostIndexTurnInfo, RoostProjectionOptions, inspect_roost_turn_for_index,
    select_authoritative_primary_turn_id,
};
use lody_ports::{PortError, PortErrorKind};
use loro_repo_client::loro_repo_types::{
    RepoError, RoostIndexEntry, RoostIndexKey, RoostQuery, WireValue,
};
use loro_repo_client::{ClientError, ReadMode, RoostHandle};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::map_client_err;
use crate::rooms::json_from_wire_value;
use crate::session_sync_roost::{RoostReadError, fetch_roost_turns_batch};

pub(crate) const MC_IDX_META_TABLE: &str = "lody_mc_meta_v1";
pub(crate) const MC_IDX_BIZ_TABLE: &str = "lody_mc_biz_v1";
pub(crate) const MC_IDX_TURN_TABLE: &str = "lody_mc_turn_v1";
pub(crate) const MC_IDX_STATE_TABLE: &str = "lody_mc_st_v1";
pub(crate) const MC_IDX_PERM_TABLE: &str = "lody_mc_perm_v1";
pub(crate) const MC_IDX_REPLY_TABLE: &str = "lody_mc_reply_v1";
pub(crate) const MC_IDX_SUPP_TABLE: &str = "lody_mc_supp_v1";

const DERIVED_TABLES: [&str; 5] = [
    MC_IDX_BIZ_TABLE,
    MC_IDX_TURN_TABLE,
    MC_IDX_STATE_TABLE,
    MC_IDX_PERM_TABLE,
    MC_IDX_REPLY_TABLE,
];

const MC_IDX_META_KEY: &[u8] = b"state";
const MC_IDX_VERSION: u32 = 2;
const EVENTS_PAGE_LIMIT: usize = 128;
const MAX_CAS_KEYS: usize = 500;
const MAX_CAS_RETRIES: usize = 8;
const SCAN_PAGE_LIMIT: usize = 500;

const SUPP_PREFIX: &[u8] = b"supp:";
const SUPP_PREFIX_END: &[u8] = b"supp;";
const BURN_PREFIX: &[u8] = b"burn:";

/// Index header persisted in `lody_mc_meta_v1`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct McIndexMeta {
    pub version: u32,
    pub encrypted: bool,
    pub event_cursor: u64,
    #[serde(default)]
    pub rebuilding: bool,
    /// Random non-zero generation token regenerated on init and every derived-table reset,
    /// binding billable-count caches against room resets or `drop_namespace` + re-pair.
    #[serde(default)]
    pub generation: u64,
}

/// Per-`businessId` entry persisted in `lody_mc_biz_v1` under `sha256(business_id)`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct McBizIndex {
    pub business_id: String,
    pub primary_turn_ids: Vec<String>,
    pub superseded_turn_ids: Vec<String>,
    #[serde(default)]
    pub used_segments: Vec<String>,
}

/// Physical turn kind persisted in `lody_mc_turn_v1`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) enum McTurnKind {
    Primary,
    State,
    PermissionResponse,
    Supersession,
    /// Out-of-order supersession target recorded before the target primary arrived.
    Tombstone,
    Other,
}

/// Per-physical-turn entry persisted in `lody_mc_turn_v1` under lowercase 32-hex `turn_id`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct McTurnIndex {
    pub kind: McTurnKind,
    pub business_id: Option<String>,
    pub role: Option<String>,
    pub user_turn_id: Option<String>,
    #[serde(default)]
    pub state_primary_turn_id: Option<String>,
    #[serde(default)]
    pub has_goal: bool,
    #[serde(default)]
    pub abandoned: bool,
    #[serde(default)]
    pub superseded: bool,
    #[serde(default)]
    pub sealed: bool,
    #[serde(default)]
    pub owner_hex: String,
}

/// Local unconfirmed upload suppression record stored in `lody_mc_supp_v1` under `supp:<turn_id>`.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct UnconfirmedUploadRecord {
    pub physical_turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub business_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome_hash: Option<String>,
    #[serde(default)]
    pub last_error_403: bool,
    #[serde(default)]
    pub created_at_ms: i64,
}

/// Burned `CreateOnce` primary record stored in `lody_mc_supp_v1` under `burn:<sha256(logical_id)>`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct BurnedPrimaryRecord {
    pub logical_turn_id: String,
    pub physical_turn_id: String,
    pub sealed_hash: String,
    #[serde(default)]
    pub burned_at_ms: i64,
}

/// Authoritative full-stream primary resolution outcome for a set of business IDs.
#[derive(Clone, Debug, Default)]
pub(crate) struct ResolvedAuthoritativePrimaries {
    /// `business_id -> authoritative physical turn_id` (lowercase hex).
    pub authoritative: HashMap<String, String>,
    /// All physical turn IDs known to be superseded across the queried business IDs.
    pub superseded_turn_ids: HashSet<String>,
    /// Business IDs present in the index whose primaries are ALL superseded or suppressed.
    pub eliminated_business_ids: HashSet<String>,
}

fn sha256_bytes(input: &[u8]) -> Vec<u8> {
    Sha256::digest(input).to_vec()
}

fn supp_key(physical_turn_id: &str) -> Vec<u8> {
    let lower = physical_turn_id.to_ascii_lowercase();
    let mut key = Vec::with_capacity(SUPP_PREFIX.len().saturating_add(lower.len()));
    key.extend_from_slice(SUPP_PREFIX);
    key.extend_from_slice(lower.as_bytes());
    key
}

fn burn_key(logical_turn_id: &str) -> Vec<u8> {
    let digest = sha256_bytes(logical_turn_id.as_bytes());
    let mut key = Vec::with_capacity(BURN_PREFIX.len().saturating_add(digest.len()));
    key.extend_from_slice(BURN_PREFIX);
    key.extend_from_slice(&digest);
    key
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

fn map_roost_client_err(err: ClientError) -> RoostReadError {
    match err {
        ClientError::Rpc(RepoError::ReceiveHalted { .. }) => RoostReadError::ReceiveHalted,
        other => RoostReadError::Port(map_client_err(other)),
    }
}

fn encode_json_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>, RoostReadError> {
    serde_json::to_vec(value)
        .map_err(|e| RoostReadError::Port(PortError::new(PortErrorKind::Internal, e.to_string())))
}

fn decode_index_json<T: DeserializeOwned>(bytes: &[u8], table: &str) -> Result<T, RoostReadError> {
    serde_json::from_slice(bytes).map_err(|e| {
        RoostReadError::Port(PortError::new(
            PortErrorKind::Internal,
            format!("corrupt client roost index entry in {table}: {e}"),
        ))
    })
}

fn push_sorted_unique(vec: &mut Vec<String>, item: String) {
    if let Err(pos) = vec.binary_search(&item) {
        vec.insert(pos, item);
    }
}

async fn read_roost_local_json(
    roost: &RoostHandle,
    query: RoostQuery,
) -> Result<Value, RoostReadError> {
    let wire = roost
        .read(query, ReadMode::LocalOnly)
        .await
        .map_err(map_roost_client_err)?;
    let parsed = json_from_wire_value(WireValue(wire)).map_err(RoostReadError::Port)?;
    Ok(parsed.get("data").cloned().unwrap_or(parsed))
}

async fn index_read_batch(
    roost: &RoostHandle,
    keys: &[RoostIndexKey],
) -> Result<Vec<Option<Vec<u8>>>, RoostReadError> {
    let mut out = Vec::with_capacity(keys.len());
    let mut offset = 0usize;
    let mut chunk_size = MAX_CAS_KEYS;

    while offset < keys.len() {
        let end = offset.saturating_add(chunk_size).min(keys.len());
        let Some(slice) = keys.get(offset..end) else {
            break;
        };
        match roost
            .read(
                RoostQuery::IndexRead {
                    keys: slice.to_vec(),
                },
                ReadMode::LocalOnly,
            )
            .await
        {
            Ok(wire) => {
                let parsed = json_from_wire_value(WireValue(wire)).map_err(RoostReadError::Port)?;
                let root = parsed.get("data").unwrap_or(&parsed);
                let values = root
                    .get("values_b64")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        RoostReadError::Port(PortError::new(
                            PortErrorKind::Internal,
                            "roost index_read response missing values_b64",
                        ))
                    })?;
                if values.len() != slice.len() {
                    return Err(RoostReadError::Port(PortError::new(
                        PortErrorKind::Internal,
                        "roost index_read response length mismatch",
                    )));
                }
                for item in values {
                    match item.as_str() {
                        Some(b64) => {
                            let bytes = STANDARD.decode(b64).map_err(|e| {
                                RoostReadError::Port(PortError::new(
                                    PortErrorKind::Internal,
                                    e.to_string(),
                                ))
                            })?;
                            out.push(Some(bytes));
                        }
                        None => out.push(None),
                    }
                }
                offset = end;
            }
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                return Err(RoostReadError::ReceiveHalted);
            }
            Err(ClientError::Rpc(RepoError::InvalidPatch(_))) if slice.len() > 1 => {
                chunk_size = (slice.len() / 2).max(1);
            }
            Err(other) => return Err(map_roost_client_err(other)),
        }
    }
    Ok(out)
}

async fn index_scan_page(
    roost: &RoostHandle,
    table: &str,
    start: Option<&[u8]>,
    end: Option<&[u8]>,
    reverse: bool,
    limit: usize,
) -> Result<(Vec<(Vec<u8>, Vec<u8>)>, usize), RoostReadError> {
    let mut active_limit = limit.clamp(1, SCAN_PAGE_LIMIT);
    loop {
        match roost
            .read(
                RoostQuery::IndexScan {
                    table: table.to_string(),
                    start_b64: start.map(|b| STANDARD.encode(b)),
                    end_b64: end.map(|b| STANDARD.encode(b)),
                    reverse,
                    limit: active_limit,
                },
                ReadMode::LocalOnly,
            )
            .await
        {
            Ok(wire) => {
                let parsed = json_from_wire_value(WireValue(wire)).map_err(RoostReadError::Port)?;
                let root = parsed.get("data").unwrap_or(&parsed);
                let rows = root.get("rows").and_then(Value::as_array).ok_or_else(|| {
                    RoostReadError::Port(PortError::new(
                        PortErrorKind::Internal,
                        "roost index_scan response missing rows",
                    ))
                })?;
                let mut decoded = Vec::with_capacity(rows.len());
                for row in rows {
                    let key_b64 = row.get("key_b64").and_then(Value::as_str).ok_or_else(|| {
                        RoostReadError::Port(PortError::new(
                            PortErrorKind::Internal,
                            "roost index_scan row missing key_b64",
                        ))
                    })?;
                    let val_b64 =
                        row.get("value_b64")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                RoostReadError::Port(PortError::new(
                                    PortErrorKind::Internal,
                                    "roost index_scan row missing value_b64",
                                ))
                            })?;
                    let k = STANDARD.decode(key_b64).map_err(|e| {
                        RoostReadError::Port(PortError::new(PortErrorKind::Internal, e.to_string()))
                    })?;
                    let v = STANDARD.decode(val_b64).map_err(|e| {
                        RoostReadError::Port(PortError::new(PortErrorKind::Internal, e.to_string()))
                    })?;
                    decoded.push((k, v));
                }
                return Ok((decoded, active_limit));
            }
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                return Err(RoostReadError::ReceiveHalted);
            }
            Err(ClientError::Rpc(RepoError::InvalidPatch(_))) if active_limit > 1 => {
                active_limit = (active_limit / 2).max(1);
            }
            Err(other) => return Err(map_roost_client_err(other)),
        }
    }
}

async fn index_scan_all_range(
    roost: &RoostHandle,
    table: &str,
    start: Option<&[u8]>,
    end: Option<&[u8]>,
) -> Result<Vec<(Vec<u8>, Vec<u8>)>, RoostReadError> {
    let mut out = Vec::new();
    let mut cursor: Option<Vec<u8>> = start.map(|s| s.to_vec());
    loop {
        let (page, used_limit) =
            index_scan_page(roost, table, cursor.as_deref(), end, false, SCAN_PAGE_LIMIT).await?;
        let page_len = page.len();
        let last_key = page.last().map(|(k, _)| k.clone());
        out.extend(page);
        if page_len < used_limit {
            break;
        }
        match last_key {
            Some(mut next) => {
                next.push(0);
                if end.is_some_and(|e| next.as_slice() >= e) {
                    break;
                }
                cursor = Some(next);
            }
            None => break,
        }
    }
    Ok(out)
}

async fn cas_index(
    roost: &RoostHandle,
    expected: Vec<RoostIndexEntry>,
    changes: Vec<RoostIndexEntry>,
) -> Result<bool, RoostReadError> {
    roost
        .compare_and_write_index(expected, changes, Vec::new())
        .await
        .map_err(map_roost_client_err)
}

fn fresh_index_generation() -> Result<u64, RoostReadError> {
    let bytes = crate::util::random_bytes::<8>().map_err(RoostReadError::Port)?;
    let val = u64::from_le_bytes(bytes);
    Ok(if val == 0 { 1 } else { val })
}

fn remove_sorted_item(list: &mut Vec<String>, item: &str) -> bool {
    if let Ok(idx) = list.binary_search_by(|v| v.as_str().cmp(item)) {
        list.remove(idx);
        true
    } else {
        let before = list.len();
        list.retain(|v| v != item);
        list.len() != before
    }
}

#[allow(clippy::too_many_arguments)]
fn prune_previous_turn_refs(
    tid: &str,
    prev: &McTurnIndex,
    next: &McTurnIndex,
    biz_map: &mut HashMap<String, McBizIndex>,
    dirty_biz: &mut HashSet<String>,
    reply_map: &mut HashMap<String, Vec<String>>,
    dirty_replies: &mut HashSet<String>,
    state_map: &mut HashMap<String, Vec<String>>,
    dirty_states: &mut HashSet<String>,
    perm_map: &mut HashMap<String, Vec<String>>,
    dirty_perms: &mut HashSet<String>,
) {
    match prev.kind {
        McTurnKind::Primary => {
            if let Some(ref old_biz) = prev.business_id {
                let kept_same = next.kind == McTurnKind::Primary
                    && next.business_id.as_deref() == Some(old_biz.as_str());
                if !kept_same
                    && let Some(biz) = biz_map.get_mut(old_biz)
                    && remove_sorted_item(&mut biz.primary_turn_ids, tid)
                {
                    dirty_biz.insert(old_biz.clone());
                }
            }
            if prev.role.as_deref() == Some("assistant")
                && let Some(ref old_utid) = prev.user_turn_id
            {
                let kept_same = next.kind == McTurnKind::Primary
                    && next.role.as_deref() == Some("assistant")
                    && next.user_turn_id.as_deref() == Some(old_utid.as_str());
                if !kept_same
                    && let Some(replies) = reply_map.get_mut(old_utid)
                    && remove_sorted_item(replies, tid)
                {
                    dirty_replies.insert(old_utid.clone());
                }
            }
        }
        McTurnKind::State => {
            if let Some(ref old_primary) = prev.state_primary_turn_id {
                let old_lower = old_primary.to_ascii_lowercase();
                let kept_same = next.kind == McTurnKind::State
                    && next
                        .state_primary_turn_id
                        .as_deref()
                        .is_some_and(|p| p.eq_ignore_ascii_case(&old_lower));
                if !kept_same
                    && let Some(states) = state_map.get_mut(&old_lower)
                    && remove_sorted_item(states, tid)
                {
                    dirty_states.insert(old_lower);
                }
            }
        }
        McTurnKind::PermissionResponse => {
            if let Some(ref old_asst) = prev.business_id {
                let kept_same = next.kind == McTurnKind::PermissionResponse
                    && next.business_id.as_deref() == Some(old_asst.as_str());
                if !kept_same
                    && let Some(perms) = perm_map.get_mut(old_asst)
                    && remove_sorted_item(perms, tid)
                {
                    dirty_perms.insert(old_asst.clone());
                }
            }
        }
        McTurnKind::Supersession | McTurnKind::Tombstone | McTurnKind::Other => {}
    }
}

/// Clears ONLY the 5 derived tables (`lody_mc_biz_v1`, `lody_mc_turn_v1`, `lody_mc_st_v1`,
/// `lody_mc_perm_v1`, `lody_mc_reply_v1`) and resets `lody_mc_meta_v1` to `event_cursor = 0`
/// with a fresh random `generation`. NEVER touches `lody_mc_supp_v1`.
async fn reset_derived_tables_and_cursor(
    roost: &RoostHandle,
    encrypted: bool,
    expected_meta_bytes: Option<Vec<u8>>,
) -> Result<Option<(McIndexMeta, Vec<u8>)>, RoostReadError> {
    let generation = fresh_index_generation()?;
    let rebuilding_meta = McIndexMeta {
        version: MC_IDX_VERSION,
        encrypted,
        event_cursor: 0,
        rebuilding: true,
        generation,
    };
    let rebuilding_bytes = encode_json_bytes(&rebuilding_meta)?;
    let marked = cas_index(
        roost,
        vec![index_entry(
            MC_IDX_META_TABLE,
            MC_IDX_META_KEY,
            expected_meta_bytes.as_deref(),
        )],
        vec![index_entry(
            MC_IDX_META_TABLE,
            MC_IDX_META_KEY,
            Some(&rebuilding_bytes),
        )],
    )
    .await?;
    if !marked {
        return Ok(None);
    }

    for table in DERIVED_TABLES {
        loop {
            let (page, _used_limit) =
                index_scan_page(roost, table, None, None, false, MAX_CAS_KEYS).await?;
            if page.is_empty() {
                break;
            }
            let deletes: Vec<RoostIndexEntry> = page
                .into_iter()
                .map(|(k, _)| index_entry(table, &k, None))
                .collect();
            let ok = cas_index(
                roost,
                vec![index_entry(
                    MC_IDX_META_TABLE,
                    MC_IDX_META_KEY,
                    Some(&rebuilding_bytes),
                )],
                deletes,
            )
            .await?;
            if !ok {
                return Ok(None);
            }
        }
    }

    let clean_meta = McIndexMeta {
        version: MC_IDX_VERSION,
        encrypted,
        event_cursor: 0,
        rebuilding: false,
        generation,
    };
    let clean_bytes = encode_json_bytes(&clean_meta)?;
    let finalized = cas_index(
        roost,
        vec![index_entry(
            MC_IDX_META_TABLE,
            MC_IDX_META_KEY,
            Some(&rebuilding_bytes),
        )],
        vec![index_entry(
            MC_IDX_META_TABLE,
            MC_IDX_META_KEY,
            Some(&clean_bytes),
        )],
    )
    .await?;
    if !finalized {
        return Ok(None);
    }
    Ok(Some((clean_meta, clean_bytes)))
}

async fn load_turn_entries(
    roost: &RoostHandle,
    turn_ids: &[String],
    turn_map: &mut HashMap<String, McTurnIndex>,
) -> Result<(), RoostReadError> {
    let mut missing = Vec::new();
    let mut seen = HashSet::new();
    for id in turn_ids {
        let lower = id.to_ascii_lowercase();
        if !turn_map.contains_key(&lower) && seen.insert(lower.clone()) {
            missing.push(lower);
        }
    }
    if missing.is_empty() {
        return Ok(());
    }
    let keys: Vec<RoostIndexKey> = missing
        .iter()
        .map(|id| index_key(MC_IDX_TURN_TABLE, id.as_bytes()))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;
    for (id, val_opt) in missing.into_iter().zip(vals) {
        if let Some(bytes) = val_opt {
            let info = decode_index_json::<McTurnIndex>(&bytes, MC_IDX_TURN_TABLE)?;
            turn_map.insert(id, info);
        }
    }
    Ok(())
}

async fn load_biz_entries(
    roost: &RoostHandle,
    biz_ids: &HashSet<String>,
    biz_map: &mut HashMap<String, McBizIndex>,
) -> Result<(), RoostReadError> {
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
        .map(|id| index_key(MC_IDX_BIZ_TABLE, &sha256_bytes(id.as_bytes())))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;
    for (id, val_opt) in missing.into_iter().zip(vals) {
        let entry = match val_opt {
            Some(bytes) => decode_index_json::<McBizIndex>(&bytes, MC_IDX_BIZ_TABLE)?,
            None => McBizIndex {
                business_id: id.clone(),
                primary_turn_ids: Vec::new(),
                superseded_turn_ids: Vec::new(),
                used_segments: Vec::new(),
            },
        };
        biz_map.insert(id, entry);
    }
    Ok(())
}

async fn load_vec_entries(
    roost: &RoostHandle,
    table: &str,
    ids: &HashSet<String>,
    hash_key: bool,
    map: &mut HashMap<String, Vec<String>>,
) -> Result<(), RoostReadError> {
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
    let vals = index_read_batch(roost, &keys).await?;
    for (id, val_opt) in missing.into_iter().zip(vals) {
        let entry = match val_opt {
            Some(bytes) => decode_index_json::<Vec<String>>(&bytes, table)?,
            None => Vec::new(),
        };
        map.insert(id, entry);
    }
    Ok(())
}

/// Advances the 6 derived tables (`lody_mc_meta_v1`, `lody_mc_biz_v1`, `lody_mc_turn_v1`,
/// `lody_mc_st_v1`, `lody_mc_perm_v1`, `lody_mc_reply_v1`) to the current local Roost event
/// cursor (`REQ-E2EE-19..20`).
///
/// - Handles `InvalidPatch` (`after > cursor`) by rebuilding only the 5 derived tables from
///   cursor 0, preserving `lody_mc_supp_v1`.
/// - Deduplicates repeated `Event::Changed` turn IDs per batch.
/// - Skips unverified sealed turns (`!body_verified || !hash_verified`).
/// - Handles out-of-order supersession via `McTurnKind::Tombstone` (`superseded: true`),
///   propagating to `biz.superseded_turn_ids` when the target primary arrives.
/// - Chunks CAS writes to `<= 500` keys with `MAX_CAS_RETRIES = 8`.
/// - Propagates `RepoError::ReceiveHalted` verbatim.
pub(crate) async fn ensure_client_roost_index_caught_up(
    roost: &RoostHandle,
    encrypted: bool,
) -> Result<McIndexMeta, RoostReadError> {
    let mut did_cursor_reset = false;
    'cas_retry: for _attempt in 0..MAX_CAS_RETRIES {
        let raw_meta_opt =
            index_read_batch(roost, &[index_key(MC_IDX_META_TABLE, MC_IDX_META_KEY)])
                .await?
                .into_iter()
                .next()
                .flatten();

        let (mut meta, mut expected_meta_bytes) = match raw_meta_opt {
            Some(bytes) => match serde_json::from_slice::<McIndexMeta>(&bytes) {
                Ok(parsed)
                    if parsed.version == MC_IDX_VERSION
                        && parsed.encrypted == encrypted
                        && !parsed.rebuilding
                        && parsed.generation != 0 =>
                {
                    (parsed, Some(bytes))
                }
                Ok(_) | Err(_) => {
                    let Some((clean_meta, clean_bytes)) =
                        reset_derived_tables_and_cursor(roost, encrypted, Some(bytes)).await?
                    else {
                        continue 'cas_retry;
                    };
                    (clean_meta, Some(clean_bytes))
                }
            },
            None => (
                McIndexMeta {
                    version: MC_IDX_VERSION,
                    encrypted,
                    event_cursor: 0,
                    rebuilding: false,
                    generation: fresh_index_generation()?,
                },
                None,
            ),
        };

        let mut page_limit = EVENTS_PAGE_LIMIT;
        loop {
            let ev_res = roost
                .read(
                    RoostQuery::Events {
                        after: meta.event_cursor.to_string(),
                        limit: page_limit,
                    },
                    ReadMode::LocalOnly,
                )
                .await;

            let ev_val = match ev_res {
                Ok(wire) => {
                    let parsed =
                        json_from_wire_value(WireValue(wire)).map_err(RoostReadError::Port)?;
                    parsed.get("data").cloned().unwrap_or(parsed)
                }
                Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                    return Err(RoostReadError::ReceiveHalted);
                }
                Err(ClientError::Rpc(RepoError::InvalidPatch(_))) => {
                    // Distinguish cursor-ahead-of-stream (`meta.event_cursor > stream_cursor`)
                    // from frame-budget overflow (`Events` returns `InvalidPatch` for both!):
                    // reset derived tables ONLY when the cursor is genuinely ahead (capped to 1
                    // reset per call); otherwise halve `page_limit` so large pages never spin.
                    if meta.event_cursor > 0 && !did_cursor_reset {
                        let stream_cursor = read_roost_event_cursor(roost).await?;
                        if meta.event_cursor > stream_cursor {
                            did_cursor_reset = true;
                            let Some((clean_meta, clean_bytes)) = reset_derived_tables_and_cursor(
                                roost,
                                encrypted,
                                expected_meta_bytes.clone(),
                            )
                            .await?
                            else {
                                continue 'cas_retry;
                            };
                            meta = clean_meta;
                            expected_meta_bytes = Some(clean_bytes);
                            page_limit = EVENTS_PAGE_LIMIT;
                            continue;
                        }
                    }
                    if page_limit > 1 {
                        page_limit = (page_limit / 2).max(1);
                        continue;
                    }
                    return Err(RoostReadError::Port(PortError::new(
                        PortErrorKind::Internal,
                        format!(
                            "roost events query failed at cursor {} with limit 1",
                            meta.event_cursor
                        ),
                    )));
                }
                Err(other) => return Err(map_roost_client_err(other)),
            };

            let events = ev_val
                .get("events")
                .and_then(Value::as_array)
                .ok_or_else(|| {
                    RoostReadError::Port(PortError::new(
                        PortErrorKind::Internal,
                        "roost events response missing events array",
                    ))
                })?;
            let next_cursor = ev_val
                .get("next_cursor")
                .and_then(|v| {
                    v.as_str()
                        .and_then(|s| s.parse::<u64>().ok())
                        .or_else(|| v.as_u64())
                })
                .ok_or_else(|| {
                    RoostReadError::Port(PortError::new(
                        PortErrorKind::Internal,
                        "roost events response missing valid next_cursor",
                    ))
                })?;
            let has_more = ev_val
                .get("has_more")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            if events.is_empty() && (!has_more || next_cursor == meta.event_cursor) {
                return Ok(meta);
            }

            let mut unique_turn_ids = Vec::new();
            let mut seen_turn_ids = HashSet::new();
            for item in events {
                if let Some(change) = item.get("change")
                    && change.get("kind").and_then(Value::as_str) == Some("changed")
                    && let Some(tid) = change.get("turn_id").and_then(Value::as_str)
                {
                    let lower = tid.to_ascii_lowercase();
                    if !lower.is_empty() && seen_turn_ids.insert(lower.clone()) {
                        unique_turn_ids.push(lower);
                    }
                }
            }

            let fetched_turns = if unique_turn_ids.is_empty() {
                HashMap::new()
            } else {
                fetch_roost_turns_batch(roost, unique_turn_ids.clone(), ReadMode::LocalOnly).await?
            };

            let mut turn_map: HashMap<String, McTurnIndex> = HashMap::new();
            load_turn_entries(roost, &unique_turn_ids, &mut turn_map).await?;

            let mut inspected: Vec<(String, RawRoostTurn, RoostIndexTurnInfo, Option<String>)> =
                Vec::with_capacity(unique_turn_ids.len());
            let mut needed_biz: HashSet<String> = HashSet::new();
            let mut needed_state_primaries: HashSet<String> = HashSet::new();
            let mut needed_perm_assts: HashSet<String> = HashSet::new();
            let mut needed_reply_users: HashSet<String> = HashSet::new();
            let mut sup_targets_to_load: Vec<String> = Vec::new();

            // Preload previously indexed secondary-table references for every `tid` in this
            // batch so repeated `Event::Changed` downgrades or re-keys prune stale entries.
            for tid in &unique_turn_ids {
                if let Some(prev) = turn_map.get(tid) {
                    match prev.kind {
                        McTurnKind::Primary => {
                            if let Some(ref biz) = prev.business_id {
                                needed_biz.insert(biz.clone());
                            }
                            if prev.role.as_deref() == Some("assistant")
                                && let Some(ref utid) = prev.user_turn_id
                            {
                                needed_reply_users.insert(utid.clone());
                            }
                        }
                        McTurnKind::State => {
                            if let Some(ref p_tid) = prev.state_primary_turn_id {
                                needed_state_primaries.insert(p_tid.to_ascii_lowercase());
                            }
                        }
                        McTurnKind::PermissionResponse => {
                            if let Some(ref asst_id) = prev.business_id {
                                needed_perm_assts.insert(asst_id.clone());
                            }
                        }
                        McTurnKind::Supersession | McTurnKind::Tombstone | McTurnKind::Other => {}
                    }
                }
            }

            for tid in &unique_turn_ids {
                let Some(turn) = fetched_turns.get(tid).cloned() else {
                    continue;
                };
                let info = inspect_roost_turn_for_index(&turn, encrypted);
                let segment_id = turn
                    .content
                    .pointer("/lodyHistory/segmentId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                match &info {
                    RoostIndexTurnInfo::Supersession { supersedes } => {
                        for s in supersedes {
                            sup_targets_to_load.push(s.to_ascii_lowercase());
                        }
                    }
                    RoostIndexTurnInfo::PermissionResponse {
                        assistant_business_id: Some(asst_id),
                        ..
                    } => {
                        needed_perm_assts.insert(asst_id.clone());
                    }
                    RoostIndexTurnInfo::Primary {
                        business_id,
                        role,
                        user_turn_id,
                        ..
                    } => {
                        if let Some(biz) = business_id {
                            needed_biz.insert(biz.clone());
                        }
                        if role.as_deref() == Some("assistant")
                            && let Some(utid) = user_turn_id
                        {
                            needed_reply_users.insert(utid.clone());
                        }
                    }
                    RoostIndexTurnInfo::State {
                        primary_turn_id,
                        business_id,
                        ..
                    } => {
                        needed_biz.insert(business_id.clone());
                        needed_state_primaries.insert(primary_turn_id.to_ascii_lowercase());
                    }
                    RoostIndexTurnInfo::PermissionResponse {
                        assistant_business_id: None,
                        ..
                    }
                    | RoostIndexTurnInfo::Invalid => {}
                }
                inspected.push((tid.clone(), turn, info, segment_id));
            }

            load_turn_entries(roost, &sup_targets_to_load, &mut turn_map).await?;
            for target_tid in &sup_targets_to_load {
                if let Some(target_info) = turn_map.get(target_tid)
                    && let Some(biz) = &target_info.business_id
                {
                    needed_biz.insert(biz.clone());
                }
            }

            let mut biz_map: HashMap<String, McBizIndex> = HashMap::new();
            let mut dirty_biz: HashSet<String> = HashSet::new();
            load_biz_entries(roost, &needed_biz, &mut biz_map).await?;

            let mut state_map: HashMap<String, Vec<String>> = HashMap::new();
            let mut dirty_states: HashSet<String> = HashSet::new();
            load_vec_entries(
                roost,
                MC_IDX_STATE_TABLE,
                &needed_state_primaries,
                false,
                &mut state_map,
            )
            .await?;

            let mut perm_map: HashMap<String, Vec<String>> = HashMap::new();
            let mut dirty_perms: HashSet<String> = HashSet::new();
            load_vec_entries(
                roost,
                MC_IDX_PERM_TABLE,
                &needed_perm_assts,
                true,
                &mut perm_map,
            )
            .await?;

            let mut reply_map: HashMap<String, Vec<String>> = HashMap::new();
            let mut dirty_replies: HashSet<String> = HashSet::new();
            load_vec_entries(
                roost,
                MC_IDX_REPLY_TABLE,
                &needed_reply_users,
                true,
                &mut reply_map,
            )
            .await?;

            let mut dirty_turns: HashSet<String> = HashSet::new();

            for (tid, turn, info, segment_id) in inspected {
                let prev_opt = turn_map.get(&tid).cloned();
                let prev_superseded = prev_opt.as_ref().is_some_and(|t| t.superseded);
                match info {
                    RoostIndexTurnInfo::Supersession { supersedes } => {
                        let next_turn = McTurnIndex {
                            kind: McTurnKind::Supersession,
                            business_id: None,
                            role: None,
                            user_turn_id: None,
                            state_primary_turn_id: None,
                            has_goal: false,
                            abandoned: false,
                            superseded: prev_superseded,
                            sealed: turn.sealed,
                            owner_hex: turn.owner_hex.to_ascii_lowercase(),
                        };
                        if let Some(ref prev) = prev_opt {
                            prune_previous_turn_refs(
                                &tid,
                                prev,
                                &next_turn,
                                &mut biz_map,
                                &mut dirty_biz,
                                &mut reply_map,
                                &mut dirty_replies,
                                &mut state_map,
                                &mut dirty_states,
                                &mut perm_map,
                                &mut dirty_perms,
                            );
                        }
                        if turn_map.get(&tid) != Some(&next_turn) {
                            turn_map.insert(tid.clone(), next_turn);
                            dirty_turns.insert(tid.clone());
                        }
                        for raw_target in supersedes {
                            let target_tid = raw_target.to_ascii_lowercase();
                            let target_biz = if let Some(existing) = turn_map.get_mut(&target_tid) {
                                if !existing.superseded {
                                    existing.superseded = true;
                                    dirty_turns.insert(target_tid.clone());
                                }
                                existing.business_id.clone()
                            } else {
                                // Out-of-order supersession: write tombstone so when the target
                                // primary arrives later, `superseded: true` propagates immediately.
                                turn_map.insert(
                                    target_tid.clone(),
                                    McTurnIndex {
                                        kind: McTurnKind::Tombstone,
                                        business_id: None,
                                        role: None,
                                        user_turn_id: None,
                                        state_primary_turn_id: None,
                                        has_goal: false,
                                        abandoned: false,
                                        superseded: true,
                                        sealed: false,
                                        owner_hex: String::new(),
                                    },
                                );
                                dirty_turns.insert(target_tid.clone());
                                None
                            };
                            if let Some(biz_id) = target_biz
                                && let Some(biz) = biz_map.get_mut(&biz_id)
                            {
                                let before_len = biz.superseded_turn_ids.len();
                                push_sorted_unique(&mut biz.superseded_turn_ids, target_tid);
                                if biz.superseded_turn_ids.len() != before_len {
                                    dirty_biz.insert(biz_id);
                                }
                            }
                        }
                    }
                    RoostIndexTurnInfo::PermissionResponse {
                        assistant_business_id,
                        ..
                    } => {
                        let next_turn = McTurnIndex {
                            kind: McTurnKind::PermissionResponse,
                            business_id: assistant_business_id.clone(),
                            role: None,
                            user_turn_id: None,
                            state_primary_turn_id: None,
                            has_goal: false,
                            abandoned: false,
                            superseded: prev_superseded,
                            sealed: turn.sealed,
                            owner_hex: turn.owner_hex.to_ascii_lowercase(),
                        };
                        if let Some(ref prev) = prev_opt {
                            prune_previous_turn_refs(
                                &tid,
                                prev,
                                &next_turn,
                                &mut biz_map,
                                &mut dirty_biz,
                                &mut reply_map,
                                &mut dirty_replies,
                                &mut state_map,
                                &mut dirty_states,
                                &mut perm_map,
                                &mut dirty_perms,
                            );
                        }
                        if turn_map.get(&tid) != Some(&next_turn) {
                            turn_map.insert(tid.clone(), next_turn);
                            dirty_turns.insert(tid.clone());
                        }
                        if let Some(asst_id) = assistant_business_id
                            && let Some(perms) = perm_map.get_mut(&asst_id)
                        {
                            let before_len = perms.len();
                            push_sorted_unique(perms, tid);
                            if perms.len() != before_len {
                                dirty_perms.insert(asst_id);
                            }
                        }
                    }
                    RoostIndexTurnInfo::Primary {
                        business_id,
                        role,
                        user_turn_id,
                        abandoned,
                        has_goal,
                        sealed,
                        owner_hex,
                        uses_lody_envelope,
                    } => {
                        let next_turn = McTurnIndex {
                            kind: McTurnKind::Primary,
                            business_id: business_id.clone(),
                            role: role.clone(),
                            user_turn_id: user_turn_id.clone(),
                            state_primary_turn_id: None,
                            has_goal,
                            abandoned,
                            superseded: prev_superseded,
                            sealed,
                            owner_hex,
                        };
                        if let Some(ref prev) = prev_opt {
                            prune_previous_turn_refs(
                                &tid,
                                prev,
                                &next_turn,
                                &mut biz_map,
                                &mut dirty_biz,
                                &mut reply_map,
                                &mut dirty_replies,
                                &mut state_map,
                                &mut dirty_states,
                                &mut perm_map,
                                &mut dirty_perms,
                            );
                        }
                        if turn_map.get(&tid) != Some(&next_turn) {
                            turn_map.insert(tid.clone(), next_turn);
                            dirty_turns.insert(tid.clone());
                        }
                        if let Some(biz_id) = business_id
                            && let Some(biz) = biz_map.get_mut(&biz_id)
                        {
                            let before_p = biz.primary_turn_ids.len();
                            push_sorted_unique(&mut biz.primary_turn_ids, tid.clone());
                            if biz.primary_turn_ids.len() != before_p {
                                dirty_biz.insert(biz_id.clone());
                            }
                            if uses_lody_envelope && let Some(seg) = segment_id {
                                let before_s = biz.used_segments.len();
                                push_sorted_unique(&mut biz.used_segments, seg);
                                if biz.used_segments.len() != before_s {
                                    dirty_biz.insert(biz_id.clone());
                                }
                            }
                            if prev_superseded {
                                let before_sup = biz.superseded_turn_ids.len();
                                push_sorted_unique(&mut biz.superseded_turn_ids, tid.clone());
                                if biz.superseded_turn_ids.len() != before_sup {
                                    dirty_biz.insert(biz_id);
                                }
                            }
                        }
                        if role.as_deref() == Some("assistant")
                            && let Some(utid) = user_turn_id
                            && let Some(replies) = reply_map.get_mut(&utid)
                        {
                            let before_len = replies.len();
                            push_sorted_unique(replies, tid);
                            if replies.len() != before_len {
                                dirty_replies.insert(utid);
                            }
                        }
                    }
                    RoostIndexTurnInfo::State {
                        primary_turn_id,
                        business_id,
                        has_goal,
                    } => {
                        let primary_lower = primary_turn_id.to_ascii_lowercase();
                        let next_turn = McTurnIndex {
                            kind: McTurnKind::State,
                            business_id: Some(business_id.clone()),
                            role: None,
                            user_turn_id: None,
                            state_primary_turn_id: Some(primary_lower.clone()),
                            has_goal,
                            abandoned: false,
                            superseded: prev_superseded,
                            sealed: turn.sealed,
                            owner_hex: turn.owner_hex.to_ascii_lowercase(),
                        };
                        if let Some(ref prev) = prev_opt {
                            prune_previous_turn_refs(
                                &tid,
                                prev,
                                &next_turn,
                                &mut biz_map,
                                &mut dirty_biz,
                                &mut reply_map,
                                &mut dirty_replies,
                                &mut state_map,
                                &mut dirty_states,
                                &mut perm_map,
                                &mut dirty_perms,
                            );
                        }
                        if turn_map.get(&tid) != Some(&next_turn) {
                            turn_map.insert(tid.clone(), next_turn);
                            dirty_turns.insert(tid.clone());
                        }
                        if let Some(biz) = biz_map.get_mut(&business_id)
                            && let Some(seg) = segment_id
                        {
                            let before_s = biz.used_segments.len();
                            push_sorted_unique(&mut biz.used_segments, seg);
                            if biz.used_segments.len() != before_s {
                                dirty_biz.insert(business_id);
                            }
                        }
                        if let Some(states) = state_map.get_mut(&primary_lower) {
                            let before_len = states.len();
                            push_sorted_unique(states, tid);
                            if states.len() != before_len {
                                dirty_states.insert(primary_lower);
                            }
                        }
                    }
                    RoostIndexTurnInfo::Invalid => {
                        // Downgrade any previously indexed entry (e.g. unsealed turn later sealed
                        // with invalid signature or edited with `__proto__`) to `McTurnKind::Other`
                        // while preserving `superseded` / `Tombstone`, and prune stale secondary
                        // links from biz/reply/state/perm tables (`REQ-E2EE-16`, `REQ-E2EE-20`).
                        let next_turn = McTurnIndex {
                            kind: if prev_opt
                                .as_ref()
                                .is_some_and(|p| p.kind == McTurnKind::Tombstone)
                            {
                                McTurnKind::Tombstone
                            } else {
                                McTurnKind::Other
                            },
                            business_id: None,
                            role: None,
                            user_turn_id: None,
                            state_primary_turn_id: None,
                            has_goal: false,
                            abandoned: false,
                            superseded: prev_superseded,
                            sealed: turn.sealed,
                            owner_hex: turn.owner_hex.to_ascii_lowercase(),
                        };
                        if let Some(ref prev) = prev_opt {
                            prune_previous_turn_refs(
                                &tid,
                                prev,
                                &next_turn,
                                &mut biz_map,
                                &mut dirty_biz,
                                &mut reply_map,
                                &mut dirty_replies,
                                &mut state_map,
                                &mut dirty_states,
                                &mut perm_map,
                                &mut dirty_perms,
                            );
                        }
                        if turn_map.get(&tid) != Some(&next_turn) {
                            turn_map.insert(tid.clone(), next_turn);
                            dirty_turns.insert(tid);
                        }
                    }
                }
            }

            let mut data_changes: Vec<RoostIndexEntry> = Vec::with_capacity(
                dirty_turns
                    .len()
                    .saturating_add(dirty_biz.len())
                    .saturating_add(dirty_states.len())
                    .saturating_add(dirty_perms.len())
                    .saturating_add(dirty_replies.len()),
            );
            for tid in dirty_turns {
                if let Some(entry) = turn_map.get(&tid) {
                    let bytes = encode_json_bytes(entry)?;
                    data_changes.push(index_entry(MC_IDX_TURN_TABLE, tid.as_bytes(), Some(&bytes)));
                }
            }
            for biz_id in dirty_biz {
                if let Some(entry) = biz_map.get(&biz_id) {
                    let bytes = encode_json_bytes(entry)?;
                    data_changes.push(index_entry(
                        MC_IDX_BIZ_TABLE,
                        &sha256_bytes(biz_id.as_bytes()),
                        Some(&bytes),
                    ));
                }
            }
            for primary_id in dirty_states {
                if let Some(entries) = state_map.get(&primary_id) {
                    let bytes = encode_json_bytes(entries)?;
                    data_changes.push(index_entry(
                        MC_IDX_STATE_TABLE,
                        primary_id.as_bytes(),
                        Some(&bytes),
                    ));
                }
            }
            for asst_id in dirty_perms {
                if let Some(entries) = perm_map.get(&asst_id) {
                    let bytes = encode_json_bytes(entries)?;
                    data_changes.push(index_entry(
                        MC_IDX_PERM_TABLE,
                        &sha256_bytes(asst_id.as_bytes()),
                        Some(&bytes),
                    ));
                }
            }
            for user_id in dirty_replies {
                if let Some(entries) = reply_map.get(&user_id) {
                    let bytes = encode_json_bytes(entries)?;
                    data_changes.push(index_entry(
                        MC_IDX_REPLY_TABLE,
                        &sha256_bytes(user_id.as_bytes()),
                        Some(&bytes),
                    ));
                }
            }

            // Prefer fitting an entire Events page into a single `<= 500` atomic CAS batch.
            if data_changes.len().saturating_add(1) > MAX_CAS_KEYS && events.len() > 1 {
                page_limit = (events.len() / 2).max(1);
                continue;
            }

            let candidate_meta = McIndexMeta {
                version: MC_IDX_VERSION,
                encrypted,
                event_cursor: next_cursor,
                rebuilding: false,
                generation: meta.generation,
            };
            let new_meta_bytes = encode_json_bytes(&candidate_meta)?;
            let expected = vec![index_entry(
                MC_IDX_META_TABLE,
                MC_IDX_META_KEY,
                expected_meta_bytes.as_deref(),
            )];

            if data_changes.len().saturating_add(1) <= MAX_CAS_KEYS {
                data_changes.push(index_entry(
                    MC_IDX_META_TABLE,
                    MC_IDX_META_KEY,
                    Some(&new_meta_bytes),
                ));
                if !cas_index(roost, expected, data_changes).await? {
                    continue 'cas_retry;
                }
            } else {
                // Single event producing > 499 idempotent key updates (e.g. mega-supersession):
                // write non-meta prefix chunks of `<= 499` keys guarded by `expected_meta`,
                // leaving `>= 1` trailing key so the final chunk (`<= 499` data keys +
                // `new_meta_bytes` = `<= 500` keys) ALWAYS commits `lody_mc_meta_v1`.
                let max_prefix_chunk = MAX_CAS_KEYS - 1;
                let mut idx = 0usize;
                let total = data_changes.len();
                let mut meta_committed = false;
                while idx < total {
                    let remaining = total.saturating_sub(idx);
                    if remaining.saturating_add(1) <= MAX_CAS_KEYS {
                        let mut final_chunk = data_changes
                            .get(idx..total)
                            .map(|s| s.to_vec())
                            .unwrap_or_default();
                        final_chunk.push(index_entry(
                            MC_IDX_META_TABLE,
                            MC_IDX_META_KEY,
                            Some(&new_meta_bytes),
                        ));
                        if !cas_index(roost, expected.clone(), final_chunk).await? {
                            continue 'cas_retry;
                        }
                        meta_committed = true;
                        idx = total;
                    } else {
                        let end = idx.saturating_add(max_prefix_chunk).min(total);
                        let chunk = data_changes
                            .get(idx..end)
                            .map(|s| s.to_vec())
                            .unwrap_or_default();
                        if !cas_index(roost, expected.clone(), chunk).await? {
                            continue 'cas_retry;
                        }
                        idx = end;
                    }
                }
                if !meta_committed
                    && !cas_index(
                        roost,
                        expected,
                        vec![index_entry(
                            MC_IDX_META_TABLE,
                            MC_IDX_META_KEY,
                            Some(&new_meta_bytes),
                        )],
                    )
                    .await?
                {
                    continue 'cas_retry;
                }
            }

            meta = candidate_meta;
            expected_meta_bytes = Some(new_meta_bytes);
            if page_limit < EVENTS_PAGE_LIMIT {
                page_limit = EVENTS_PAGE_LIMIT;
            }
            if !has_more {
                return Ok(meta);
            }
        }
    }

    Err(RoostReadError::Port(PortError::new(
        PortErrorKind::Conflict,
        "client roost index CAS retry budget exhausted",
    )))
}

/// Resolves the authoritative primary `turn_id` for each requested `business_id` using the
/// full-stream `lody_mc_biz_v1` index (`REQ-E2EE-21`).
///
/// - Excludes `superseded_turn_ids` and `opts.suppressed_turn_ids`.
/// - Orders multi-primary candidates by Roost `Headers`/stream chronological order
///   (ascending 32-char lowercase hex `turn_id`), NEVER `Events` arrival order.
/// - Adaptively backfills any missing candidate bodies via `fetch_roost_turns_batch`.
/// - Delegates final multi-primary selection to `select_authoritative_primary_turn_id`
///   (exact parity with `roost-message-state.ts:713-776`).
pub(crate) async fn resolve_authoritative_primary_turn_ids(
    roost: &RoostHandle,
    business_ids: &HashSet<String>,
    loaded_turns: &HashMap<String, RawRoostTurn>,
    opts: &RoostProjectionOptions,
) -> Result<ResolvedAuthoritativePrimaries, RoostReadError> {
    if business_ids.is_empty() {
        return Ok(ResolvedAuthoritativePrimaries::default());
    }

    let queried: Vec<String> = business_ids.iter().cloned().collect();
    let biz_entries = read_biz_entries_batch(roost, &queried).await?;

    let mut out = ResolvedAuthoritativePrimaries::default();
    let mut multi_candidates: Vec<(String, Vec<String>)> = Vec::new();
    let mut missing_turn_ids: Vec<String> = Vec::new();
    let mut missing_seen: HashSet<String> = HashSet::new();

    for (biz_id, entry) in biz_entries {
        let superseded: HashSet<String> = entry
            .superseded_turn_ids
            .iter()
            .map(|s| s.to_ascii_lowercase())
            .collect();
        out.superseded_turn_ids.extend(superseded.iter().cloned());

        if entry.primary_turn_ids.is_empty() {
            continue;
        }

        let mut live: Vec<String> = entry
            .primary_turn_ids
            .iter()
            .map(|s| s.to_ascii_lowercase())
            .filter(|tid| !superseded.contains(tid) && !opts.suppressed_turn_ids.contains(tid))
            .collect();
        // `RoostQuery::Headers` orders turns strictly by 16-byte TurnId ascending
        // (= 32-char lowercase hex ascending = oldest-to-newest stream order).
        live.sort();
        live.dedup();

        if live.is_empty() {
            out.eliminated_business_ids.insert(biz_id);
            continue;
        }
        if live.len() == 1 {
            if let Some(sole) = live.into_iter().next() {
                out.authoritative.insert(biz_id, sole);
            }
            continue;
        }

        for tid in &live {
            if !loaded_turns.contains_key(tid) && missing_seen.insert(tid.clone()) {
                missing_turn_ids.push(tid.clone());
            }
        }
        multi_candidates.push((biz_id, live));
    }

    let backfilled = if missing_turn_ids.is_empty() {
        HashMap::new()
    } else {
        fetch_roost_turns_batch(roost, missing_turn_ids, ReadMode::LocalOnly).await?
    };

    for (biz_id, live_ids) in multi_candidates {
        let mut candidates_oldest_first = Vec::with_capacity(live_ids.len());
        for tid in &live_ids {
            if let Some(turn) = loaded_turns.get(tid).or_else(|| backfilled.get(tid)) {
                candidates_oldest_first.push(turn.clone());
            }
        }
        if let Some(winner) =
            select_authoritative_primary_turn_id(&candidates_oldest_first, &biz_id, opts)
        {
            out.authoritative.insert(biz_id, winner);
        } else {
            out.eliminated_business_ids.insert(biz_id);
        }
    }

    Ok(out)
}

/// Batch-reads `lody_mc_biz_v1` entries for `business_ids`.
pub(crate) async fn read_biz_entries_batch(
    roost: &RoostHandle,
    business_ids: &[String],
) -> Result<HashMap<String, McBizIndex>, RoostReadError> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for biz in business_ids {
        if seen.insert(biz.clone()) {
            unique.push(biz.clone());
        }
    }
    if unique.is_empty() {
        return Ok(HashMap::new());
    }
    let keys: Vec<RoostIndexKey> = unique
        .iter()
        .map(|biz| index_key(MC_IDX_BIZ_TABLE, &sha256_bytes(biz.as_bytes())))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;
    let mut out = HashMap::new();
    for (biz, val_opt) in unique.into_iter().zip(vals) {
        if let Some(bytes) = val_opt {
            let entry = decode_index_json::<McBizIndex>(&bytes, MC_IDX_BIZ_TABLE)?;
            out.insert(biz, entry);
        }
    }
    Ok(out)
}

/// Batch-reads `lody_mc_st_v1` state turn IDs for `primary_turn_ids`.
pub(crate) async fn read_state_turn_ids_for_primaries(
    roost: &RoostHandle,
    primary_turn_ids: &[String],
) -> Result<HashMap<String, Vec<String>>, RoostReadError> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for tid in primary_turn_ids {
        let lower = tid.to_ascii_lowercase();
        if seen.insert(lower.clone()) {
            unique.push(lower);
        }
    }
    if unique.is_empty() {
        return Ok(HashMap::new());
    }
    let keys: Vec<RoostIndexKey> = unique
        .iter()
        .map(|tid| index_key(MC_IDX_STATE_TABLE, tid.as_bytes()))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;
    let mut out = HashMap::new();
    for (tid, val_opt) in unique.into_iter().zip(vals) {
        if let Some(bytes) = val_opt {
            let state_ids = decode_index_json::<Vec<String>>(&bytes, MC_IDX_STATE_TABLE)?;
            if !state_ids.is_empty() {
                out.insert(tid, state_ids);
            }
        }
    }
    Ok(out)
}

/// Batch-reads `lody_mc_perm_v1` permission-response turn IDs keyed by `sha256(assistant_business_id)`.
pub(crate) async fn read_perm_turn_ids_for_assistants(
    roost: &RoostHandle,
    assistant_business_ids: &[String],
) -> Result<HashMap<String, Vec<String>>, RoostReadError> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for biz in assistant_business_ids {
        if !biz.is_empty() && seen.insert(biz.clone()) {
            unique.push(biz.clone());
        }
    }
    if unique.is_empty() {
        return Ok(HashMap::new());
    }
    let keys: Vec<RoostIndexKey> = unique
        .iter()
        .map(|biz| index_key(MC_IDX_PERM_TABLE, &sha256_bytes(biz.as_bytes())))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;
    let mut out = HashMap::new();
    for (biz, val_opt) in unique.into_iter().zip(vals) {
        if let Some(bytes) = val_opt {
            let perm_ids = decode_index_json::<Vec<String>>(&bytes, MC_IDX_PERM_TABLE)?;
            if !perm_ids.is_empty() {
                out.insert(biz, perm_ids);
            }
        }
    }
    Ok(out)
}

/// Batch-reads `lody_mc_reply_v1` assistant primary turn IDs keyed by `sha256(user_business_id)`.
#[allow(dead_code)]
pub(crate) async fn read_reply_turn_ids_for_users(
    roost: &RoostHandle,
    user_business_ids: &[String],
) -> Result<HashMap<String, Vec<String>>, RoostReadError> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for biz in user_business_ids {
        if !biz.is_empty() && seen.insert(biz.clone()) {
            unique.push(biz.clone());
        }
    }
    if unique.is_empty() {
        return Ok(HashMap::new());
    }
    let keys: Vec<RoostIndexKey> = unique
        .iter()
        .map(|biz| index_key(MC_IDX_REPLY_TABLE, &sha256_bytes(biz.as_bytes())))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;
    let mut out = HashMap::new();
    for (biz, val_opt) in unique.into_iter().zip(vals) {
        if let Some(bytes) = val_opt {
            let reply_ids = decode_index_json::<Vec<String>>(&bytes, MC_IDX_REPLY_TABLE)?;
            if !reply_ids.is_empty() {
                out.insert(biz, reply_ids);
            }
        }
    }
    Ok(out)
}

/// Scans `lody_mc_turn_v1` in chronological (`reverse == false`) or reverse chronological
/// (`reverse == true`) order, returning `(entries, used_limit)` so callers compare against the
/// adaptive page limit actually used by `index_scan_page` rather than the requested limit.
pub(crate) async fn scan_turn_entries(
    roost: &RoostHandle,
    reverse: bool,
    limit: usize,
    cursor_turn_id: Option<&str>,
) -> Result<(Vec<(String, McTurnIndex)>, usize), RoostReadError> {
    let (start_buf, end_buf) = if reverse {
        (
            None,
            cursor_turn_id.map(|s| s.to_ascii_lowercase().into_bytes()),
        )
    } else {
        let s = cursor_turn_id.map(|s| {
            let mut bytes = s.to_ascii_lowercase().into_bytes();
            bytes.push(0);
            bytes
        });
        (s, None)
    };
    let (page, used_limit) = index_scan_page(
        roost,
        MC_IDX_TURN_TABLE,
        start_buf.as_deref(),
        end_buf.as_deref(),
        reverse,
        limit,
    )
    .await?;
    let mut out = Vec::with_capacity(page.len());
    for (k, v) in page {
        let tid = String::from_utf8(k).map_err(|e| {
            RoostReadError::Port(PortError::new(
                PortErrorKind::Internal,
                format!("non-utf8 turn key in {MC_IDX_TURN_TABLE}: {e}"),
            ))
        })?;
        let info = decode_index_json::<McTurnIndex>(&v, MC_IDX_TURN_TABLE)?;
        out.push((tid, info));
    }
    Ok((out, used_limit))
}

/// Scans ALL entries in `lody_mc_turn_v1` in chronological order (oldest first).
pub(crate) async fn scan_all_turn_entries(
    roost: &RoostHandle,
) -> Result<Vec<(String, McTurnIndex)>, RoostReadError> {
    let rows = index_scan_all_range(roost, MC_IDX_TURN_TABLE, None, None).await?;
    let mut out = Vec::with_capacity(rows.len());
    for (k, v) in rows {
        let tid = String::from_utf8(k).map_err(|e| {
            RoostReadError::Port(PortError::new(
                PortErrorKind::Internal,
                format!("non-utf8 turn key in {MC_IDX_TURN_TABLE}: {e}"),
            ))
        })?;
        let info = decode_index_json::<McTurnIndex>(&v, MC_IDX_TURN_TABLE)?;
        out.push((tid, info));
    }
    Ok(out)
}

/// Returns the current local Roost event cursor (cheap single query for cache keys).
pub(crate) async fn read_roost_event_cursor(roost: &RoostHandle) -> Result<u64, RoostReadError> {
    let data = read_roost_local_json(roost, RoostQuery::Changes).await?;
    Ok(data
        .get("cursor")
        .and_then(|v| {
            v.as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .or_else(|| v.as_u64())
        })
        .unwrap_or(0))
}

// ---------------------------------------------------------------------------
// `lody_mc_supp_v1` CRUD (NEVER cleared on derived index rebuild)
// ---------------------------------------------------------------------------

/// Loads all local unconfirmed-upload suppression records from `lody_mc_supp_v1`.
pub(crate) async fn load_unconfirmed_uploads(
    roost: &RoostHandle,
) -> Result<Vec<UnconfirmedUploadRecord>, RoostReadError> {
    let rows = index_scan_all_range(
        roost,
        MC_IDX_SUPP_TABLE,
        Some(SUPP_PREFIX),
        Some(SUPP_PREFIX_END),
    )
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (_k, v) in rows {
        let mut rec = decode_index_json::<UnconfirmedUploadRecord>(&v, MC_IDX_SUPP_TABLE)?;
        rec.physical_turn_id = rec.physical_turn_id.to_ascii_lowercase();
        out.push(rec);
    }
    Ok(out)
}

/// Loads the set of lowercase physical `turn_id`s currently suppressed in `lody_mc_supp_v1`.
pub(crate) async fn load_suppressed_turn_ids(
    roost: &RoostHandle,
) -> Result<HashSet<String>, RoostReadError> {
    let records = load_unconfirmed_uploads(roost).await?;
    Ok(records
        .into_iter()
        .map(|r| r.physical_turn_id.to_ascii_lowercase())
        .collect())
}

/// Inserts or updates one unconfirmed-upload suppression record in `lody_mc_supp_v1`.
#[allow(dead_code)]
pub(crate) async fn upsert_unconfirmed_upload(
    roost: &RoostHandle,
    record: &UnconfirmedUploadRecord,
) -> Result<(), RoostReadError> {
    let mut normalized = record.clone();
    normalized.physical_turn_id = normalized.physical_turn_id.to_ascii_lowercase();
    let key = supp_key(&normalized.physical_turn_id);
    let bytes = encode_json_bytes(&normalized)?;
    let committed = cas_index(
        roost,
        Vec::new(),
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, Some(&bytes))],
    )
    .await?;
    if !committed {
        return Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "unconditional unconfirmed_upload upsert did not commit",
        )));
    }
    Ok(())
}

/// Deletes one unconfirmed-upload suppression record from `lody_mc_supp_v1`.
#[allow(dead_code)]
pub(crate) async fn remove_unconfirmed_upload(
    roost: &RoostHandle,
    physical_turn_id: &str,
) -> Result<(), RoostReadError> {
    let key = supp_key(physical_turn_id);
    let committed = cas_index(
        roost,
        Vec::new(),
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, None)],
    )
    .await?;
    if !committed {
        return Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "unconditional unconfirmed_upload remove did not commit",
        )));
    }
    Ok(())
}

/// Clears all non-in-flight `UnconfirmedUpload` records for this room after a verified healthy
/// push/outbox drain, returning how many records were removed.
pub(crate) async fn clear_room_unconfirmed_uploads(
    roost: &RoostHandle,
    in_flight_turn_ids: &HashSet<String>,
) -> Result<usize, RoostReadError> {
    let existing = load_unconfirmed_uploads(roost).await?;
    let to_delete: Vec<RoostIndexEntry> = existing
        .into_iter()
        .filter(|rec| !in_flight_turn_ids.contains(&rec.physical_turn_id.to_ascii_lowercase()))
        .map(|rec| index_entry(MC_IDX_SUPP_TABLE, &supp_key(&rec.physical_turn_id), None))
        .collect();
    let count = to_delete.len();
    for chunk in to_delete.chunks(MAX_CAS_KEYS) {
        let committed = cas_index(roost, Vec::new(), chunk.to_vec()).await?;
        if !committed {
            return Err(RoostReadError::Port(PortError::new(
                PortErrorKind::Conflict,
                "unconditional unconfirmed_upload clear did not commit",
            )));
        }
    }
    Ok(count)
}

/// Records a burned `CreateOnce` primary in `lody_mc_supp_v1` (`REQ-WRITE-07`).
#[allow(dead_code)]
pub(crate) async fn mark_burned_primary(
    roost: &RoostHandle,
    record: &BurnedPrimaryRecord,
) -> Result<(), RoostReadError> {
    let mut normalized = record.clone();
    normalized.physical_turn_id = normalized.physical_turn_id.to_ascii_lowercase();
    normalized.sealed_hash = normalized.sealed_hash.to_ascii_lowercase();
    let key = burn_key(&normalized.logical_turn_id);
    let bytes = encode_json_bytes(&normalized)?;
    let committed = cas_index(
        roost,
        Vec::new(),
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, Some(&bytes))],
    )
    .await?;
    if !committed {
        return Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "unconditional burned_primary write did not commit",
        )));
    }
    Ok(())
}

/// Reads a burned primary record without removing it.
#[allow(dead_code)]
pub(crate) async fn peek_burned_primary(
    roost: &RoostHandle,
    logical_turn_id: &str,
) -> Result<Option<BurnedPrimaryRecord>, RoostReadError> {
    let key = burn_key(logical_turn_id);
    let raw = index_read_batch(roost, &[index_key(MC_IDX_SUPP_TABLE, &key)])
        .await?
        .into_iter()
        .next()
        .flatten();
    match raw {
        Some(bytes) => Ok(Some(decode_index_json::<BurnedPrimaryRecord>(
            &bytes,
            MC_IDX_SUPP_TABLE,
        )?)),
        None => Ok(None),
    }
}

/// Atomically reads and removes a burned primary record via CAS (`MAX_CAS_RETRIES = 8`).
#[allow(dead_code)]
pub(crate) async fn take_burned_primary(
    roost: &RoostHandle,
    logical_turn_id: &str,
) -> Result<Option<BurnedPrimaryRecord>, RoostReadError> {
    let key = burn_key(logical_turn_id);
    for _ in 0..MAX_CAS_RETRIES {
        let raw = index_read_batch(roost, &[index_key(MC_IDX_SUPP_TABLE, &key)])
            .await?
            .into_iter()
            .next()
            .flatten();
        let Some(bytes) = raw else {
            return Ok(None);
        };
        let record = decode_index_json::<BurnedPrimaryRecord>(&bytes, MC_IDX_SUPP_TABLE)?;
        let committed = cas_index(
            roost,
            vec![index_entry(MC_IDX_SUPP_TABLE, &key, Some(&bytes))],
            vec![index_entry(MC_IDX_SUPP_TABLE, &key, None)],
        )
        .await?;
        if committed {
            return Ok(Some(record));
        }
    }
    Err(RoostReadError::Port(PortError::new(
        PortErrorKind::Conflict,
        "burned primary take CAS retry budget exhausted",
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rpc::roost_access::{
        RoostBillableCountCache, RoostReadSync, count_roost_billable_user_turns,
        find_latest_roost_user_turn, find_roost_turn_by_id, read_full_roost_history,
    };
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{SessionId, WorkspaceId};
    use loro_repo_client::loro_repo_types::{
        ClientEnvelope, ClientRequest, RepoError, RoostQuery, RpcResult, ServerMessage, TxId,
        decode_json_body, encode_length_prefixed,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    struct MockRoostState {
        /// Ordered turns oldest-first (matching Roost chronological order).
        turns_oldest_first: Vec<Value>,
        /// Event log entries: `(cursor, turn_id)` allowing out-of-order / duplicate / reset scenarios.
        events: Vec<(u64, String)>,
        /// Local non-replicated index tables `(table, key) -> value`.
        index_tables: BTreeMap<(String, Vec<u8>), Vec<u8>>,
        /// Optional simulated frame-budget cap for `RoostQuery::Events`.
        max_events_limit: Option<usize>,
        /// Optional simulated frame-budget cap for `RoostQuery::IndexScan`.
        max_scan_limit: Option<usize>,
    }

    impl MockRoostState {
        fn new() -> Self {
            Self {
                turns_oldest_first: Vec::new(),
                events: Vec::new(),
                index_tables: BTreeMap::new(),
                max_events_limit: None,
                max_scan_limit: None,
            }
        }

        fn push_turn(&mut self, turn: Value) {
            let tid = turn["turn_id"].as_str().expect("turn_id").to_string();
            let next_cursor = self.events.last().map_or(1, |(c, _)| c + 1);
            self.turns_oldest_first.push(turn);
            self.events.push((next_cursor, tid));
        }

        fn max_cursor(&self) -> u64 {
            self.events.last().map_or(0, |(c, _)| *c)
        }
    }

    fn spawn_mock_roost_server(
        state: Arc<Mutex<MockRoostState>>,
    ) -> (Arc<RepoClient>, tokio::task::JoinHandle<()>) {
        let (client_io, server_io) = duplex(512 * 1024);
        let handle = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let reply = {
                    let mut st = state.lock();
                    match env.request {
                        ClientRequest::RoostCompareAndWriteIndex {
                            expected, changes, ..
                        } => {
                            let matched = expected.iter().all(|e| {
                                let k = STANDARD.decode(&e.key_b64).unwrap_or_default();
                                let exp_v = e
                                    .value_b64
                                    .as_deref()
                                    .map(|b| STANDARD.decode(b).unwrap_or_default());
                                st.index_tables.get(&(e.table.clone(), k)) == exp_v.as_ref()
                            });
                            if matched {
                                for ch in changes {
                                    let k = STANDARD.decode(&ch.key_b64).unwrap_or_default();
                                    match ch.value_b64 {
                                        Some(b) => {
                                            let v = STANDARD.decode(b).unwrap_or_default();
                                            st.index_tables.insert((ch.table, k), v);
                                        }
                                        None => {
                                            st.index_tables.remove(&(ch.table, k));
                                        }
                                    }
                                }
                            }
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::RoostIndexCas {
                                    tx_id: TxId(1),
                                    committed: matched,
                                },
                            }
                        }
                        ClientRequest::RoostRead { query, .. } => match query {
                            RoostQuery::Events { after, limit } => {
                                let after_u = after.parse::<u64>().unwrap_or(0);
                                let max_c = st.max_cursor();
                                if after_u > max_c {
                                    ServerMessage::Err {
                                        req_id: env.req_id,
                                        error: RepoError::InvalidPatch(
                                            "event cursor ahead of stream; reset snapshot"
                                                .to_string(),
                                        ),
                                    }
                                } else if st.max_events_limit.is_some_and(|cap| limit > cap) {
                                    ServerMessage::Err {
                                        req_id: env.req_id,
                                        error: RepoError::InvalidPatch(
                                            "events frame budget exceeded".to_string(),
                                        ),
                                    }
                                } else {
                                    let page: Vec<(u64, String)> = st
                                        .events
                                        .iter()
                                        .filter(|(c, _)| *c > after_u)
                                        .take(limit)
                                        .cloned()
                                        .collect();
                                    let next_c = page.last().map_or(after_u, |(c, _)| *c);
                                    let events: Vec<Value> = page
                                        .into_iter()
                                        .map(|(c, tid)| {
                                            json!({
                                                "cursor": c.to_string(),
                                                "change": { "kind": "changed", "turn_id": tid }
                                            })
                                        })
                                        .collect();
                                    ServerMessage::Ok {
                                        req_id: env.req_id,
                                        data: RpcResult::DocSnapshot {
                                            tx_id: TxId(1),
                                            room_tx_id: TxId(1),
                                            value: serde_json::from_value(json!({
                                                "data": {
                                                    "events": events,
                                                    "next_cursor": next_c.to_string(),
                                                    "has_more": next_c < max_c
                                                }
                                            }))
                                            .expect("events"),
                                        },
                                    }
                                }
                            }
                            RoostQuery::Headers { before, limit, .. } => {
                                let mut newest: Vec<&Value> =
                                    st.turns_oldest_first.iter().rev().collect();
                                let start = match before {
                                    Some(ref cursor) => newest
                                        .iter()
                                        .position(|t| {
                                            t["turn_id"].as_str() == Some(cursor.as_str())
                                        })
                                        .map(|p| p + 1)
                                        .unwrap_or(newest.len()),
                                    None => 0,
                                };
                                let end = (start + limit).min(newest.len());
                                let headers: Vec<Value> = newest
                                    .drain(start..end)
                                    .map(|t| json!({ "header": { "turn_id": t["turn_id"] } }))
                                    .collect();
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": {
                                                "headers": headers,
                                                "has_more": end < st.turns_oldest_first.len()
                                            }
                                        }))
                                        .expect("headers"),
                                    },
                                }
                            }
                            RoostQuery::Turns { turn_ids } => {
                                let turns: Vec<Value> = turn_ids
                                    .iter()
                                    .filter_map(|id| {
                                        st.turns_oldest_first
                                            .iter()
                                            .find(|t| t["turn_id"].as_str() == Some(id.as_str()))
                                            .map(|t| json!({ "status": "found", "turn": t }))
                                    })
                                    .collect();
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "turns": turns }
                                        }))
                                        .expect("turns"),
                                    },
                                }
                            }
                            RoostQuery::IndexRead { keys } => {
                                let values_b64: Vec<Value> = keys
                                    .iter()
                                    .map(|k| {
                                        let raw_k = STANDARD.decode(&k.key_b64).unwrap_or_default();
                                        match st.index_tables.get(&(k.table.clone(), raw_k)) {
                                            Some(v) => Value::String(STANDARD.encode(v)),
                                            None => Value::Null,
                                        }
                                    })
                                    .collect();
                                ServerMessage::Ok {
                                    req_id: env.req_id,
                                    data: RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "values_b64": values_b64 }
                                        }))
                                        .expect("index_read"),
                                    },
                                }
                            }
                            RoostQuery::IndexScan {
                                table,
                                start_b64,
                                end_b64,
                                reverse,
                                limit,
                            } => {
                                if st.max_scan_limit.is_some_and(|cap| limit > cap) {
                                    ServerMessage::Err {
                                        req_id: env.req_id,
                                        error: RepoError::InvalidPatch(
                                            "index_scan frame budget exceeded".to_string(),
                                        ),
                                    }
                                } else {
                                    let start = start_b64.and_then(|s| STANDARD.decode(s).ok());
                                    let end = end_b64.and_then(|e| STANDARD.decode(e).ok());
                                    let mut rows: Vec<(&Vec<u8>, &Vec<u8>)> = st
                                        .index_tables
                                        .iter()
                                        .filter(|((t, k), _)| {
                                            t == &table
                                                && start
                                                    .as_ref()
                                                    .is_none_or(|s| k.as_slice() >= s.as_slice())
                                                && end
                                                    .as_ref()
                                                    .is_none_or(|e| k.as_slice() < e.as_slice())
                                        })
                                        .map(|((_, k), v)| (k, v))
                                        .collect();
                                    if reverse {
                                        rows.reverse();
                                    }
                                    let out: Vec<Value> = rows
                                        .into_iter()
                                        .take(limit)
                                        .map(|(k, v)| {
                                            json!({
                                                "key_b64": STANDARD.encode(k),
                                                "value_b64": STANDARD.encode(v)
                                            })
                                        })
                                        .collect();
                                    ServerMessage::Ok {
                                        req_id: env.req_id,
                                        data: RpcResult::DocSnapshot {
                                            tx_id: TxId(1),
                                            room_tx_id: TxId(1),
                                            value: serde_json::from_value(json!({
                                                "data": { "rows": out }
                                            }))
                                            .expect("index_scan"),
                                        },
                                    }
                                }
                            }
                            RoostQuery::Changes => ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "cursor": st.max_cursor().to_string() }
                                    }))
                                    .expect("changes"),
                                },
                            },
                            _ => ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({ "data": {} }))
                                        .expect("other"),
                                },
                            },
                        },
                        _ => ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                            },
                        },
                    }
                };
                if let Ok(frame) = encode_length_prefixed(&reply)
                    && writer.write_all(&frame).await.is_err()
                {
                    break;
                }
            }
        });
        let client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        (client, handle)
    }

    fn hex_tid(n: u32) -> String {
        format!("{n:032x}")
    }

    fn user_turn(tid: &str, owner: &str, biz: &str, status: &str, text: &str) -> Value {
        json!({
            "turn_id": tid,
            "owner": owner,
            "parents": [],
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": biz,
                    "segmentId": "primary"
                },
                "content": {
                    "id": biz,
                    "role": "user",
                    "status": status,
                    "timestamp": "2026-12-18T00:00:00Z",
                    "items": [{ "type": "text", "text": text }]
                }
            }
        })
    }

    #[tokio::test]
    async fn out_of_order_supersession_duplicate_events_and_cursor_reset_preserve_suppression_table()
     {
        let owner = "a".repeat(64);
        let state = Arc::new(Mutex::new(MockRoostState::new()));
        let t_target = hex_tid(10);
        let t_sup = hex_tid(20);
        let t_keep = hex_tid(30);

        // 1. Supersession arrives in Events BEFORE target primary is indexed!
        {
            let mut st = state.lock();
            st.push_turn(json!({
                "turn_id": t_sup,
                "owner": owner,
                "parents": [{ "id": t_target, "hash": "f".repeat(64) }],
                "next_seq": 1,
                "sealed": true,
                "body_verified": true,
                "hash_verified": true,
                "content": {
                    "lodyHistory": {
                        "version": "1",
                        "kind": "supersession",
                        "businessId": "sup-1",
                        "segmentId": "supersession"
                    },
                    "content": {
                        "version": "1",
                        "supersedes": [t_target]
                    }
                }
            }));
        }

        let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
        let ws = WorkspaceId("ws-idx".to_string());
        let sid = SessionId("s-idx".to_string());
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

        // Seed an UnconfirmedUpload + BurnedPrimary in `lody_mc_supp_v1` BEFORE indexing & reset!
        let supp_rec = UnconfirmedUploadRecord {
            physical_turn_id: hex_tid(99),
            kind: Some("permission_response".to_string()),
            business_id: Some("a-1".to_string()),
            item_index: None,
            request_id: Some("req-1".to_string()),
            outcome_hash: Some("hash-1".to_string()),
            last_error_403: true,
            created_at_ms: 1_000,
        };
        upsert_unconfirmed_upload(&roost, &supp_rec)
            .await
            .expect("upsert supp");
        mark_burned_primary(
            &roost,
            &BurnedPrimaryRecord {
                logical_turn_id: "burned-biz".to_string(),
                physical_turn_id: hex_tid(88),
                sealed_hash: "e".repeat(64),
                burned_at_ms: 1_000,
            },
        )
        .await
        .expect("mark burned");

        // Index supersession first -> persists tombstone `superseded: true` in `lody_mc_turn_v1`.
        ensure_client_roost_index_caught_up(&roost, true)
            .await
            .expect("catch up 1");

        // 2. Now target primary arrives AND emits duplicate Event::Changed pulses!
        {
            let mut st = state.lock();
            st.push_turn(user_turn(
                &t_target,
                &owner,
                "u-superseded",
                "handled",
                "old",
            ));
            // Duplicate Event::Changed for same turn_id (simulating edit -> seal pulses)
            let dup_c = st.max_cursor() + 1;
            st.events.push((dup_c, t_target.clone()));
            st.push_turn(user_turn(&t_keep, &owner, "u-keep", "handled", "kept"));
        }

        ensure_client_roost_index_caught_up(&roost, true)
            .await
            .expect("catch up 2");

        // Target primary must be superseded via tombstone propagation; only `u-keep` resolves!
        let query_biz: HashSet<String> = ["u-superseded".to_string(), "u-keep".to_string()]
            .into_iter()
            .collect();
        let auth = resolve_authoritative_primary_turn_ids(
            &roost,
            &query_biz,
            &HashMap::new(),
            &RoostProjectionOptions {
                encrypted: true,
                ..Default::default()
            },
        )
        .await
        .expect("resolve authoritative");
        assert!(
            !auth.authoritative.contains_key("u-superseded"),
            "out-of-order supersession tombstone must propagate to biz.superseded_turn_ids"
        );
        assert_eq!(
            auth.authoritative.get("u-keep").map(String::as_str),
            Some(t_keep.as_str())
        );

        // Verify duplicate Event::Changed did not duplicate entries in `lody_mc_biz_v1`.
        let mut biz = HashMap::new();
        let biz_query = HashSet::from(["u-superseded".to_string()]);
        load_biz_entries(&roost, &biz_query, &mut biz)
            .await
            .expect("load biz");
        let rec = biz.get("u-superseded").expect("biz record");
        assert_eq!(rec.primary_turn_ids, vec![t_target.clone()]);
        assert_eq!(rec.superseded_turn_ids, vec![t_target.clone()]);

        // 3. Simulate `InvalidPatch` (cursor ahead of stream): shrink server event log so stored
        // cursor > server max_cursor -> triggers cursor reset-to-0 rebuild of derived tables
        // while PRESERVING `lody_mc_supp_v1`!
        {
            let mut st = state.lock();
            st.turns_oldest_first.retain(|t| t["turn_id"] == t_keep);
            st.events = vec![(1, t_keep.clone())];
        }
        let meta_after_reset = ensure_client_roost_index_caught_up(&roost, true)
            .await
            .expect("InvalidPatch triggers cursor reset rebuild");
        assert_eq!(meta_after_reset.event_cursor, 1);
        assert!(
            load_suppressed_turn_ids(&roost)
                .await
                .expect("supp preserved")
                .contains(&hex_tid(99)),
            "cursor reset rebuild must NEVER wipe lody_mc_supp_v1"
        );

        // 4. Verify `lody_mc_supp_v1` CRUD (`clear_room_unconfirmed_uploads` preserves in-flight,
        // `peek_burned_primary`, `take_burned_primary`).
        let inflight = HashSet::from([hex_tid(99)]);
        clear_room_unconfirmed_uploads(&roost, &inflight)
            .await
            .expect("clear preserving in-flight");
        assert!(
            load_suppressed_turn_ids(&roost)
                .await
                .expect("still present")
                .contains(&hex_tid(99))
        );
        clear_room_unconfirmed_uploads(&roost, &HashSet::new())
            .await
            .expect("clear all");
        assert!(
            load_suppressed_turn_ids(&roost)
                .await
                .expect("cleared")
                .is_empty()
        );
        let peeked = peek_burned_primary(&roost, "burned-biz")
            .await
            .expect("peek burned")
            .expect("burned exists");
        assert_eq!(peeked.physical_turn_id, hex_tid(88));
        let taken = take_burned_primary(&roost, "burned-biz")
            .await
            .expect("take burned")
            .expect("burned taken");
        assert_eq!(taken.sealed_hash, "e".repeat(64));
        assert!(
            peek_burned_primary(&roost, "burned-biz")
                .await
                .expect("peek after take")
                .is_none()
        );

        srv.abort();
    }

    #[tokio::test]
    async fn explicit_roost_read_apis_apply_state_patches_count_billable_and_read_full_history() {
        let owner = "b".repeat(64);
        let state = Arc::new(Mutex::new(MockRoostState::new()));
        let t_u1 = hex_tid(1);
        let t_u1_state = hex_tid(2);
        let t_u2_abandoned = hex_tid(3);
        let t_u3_unverified = hex_tid(4);
        let t_u4_suppressed = hex_tid(5);
        let t_u5 = hex_tid(6);
        let t_a1 = hex_tid(7);

        {
            let mut st = state.lock();
            st.push_turn(user_turn(&t_u1, &owner, "u-1", "pending", "first"));
            // State patch updating `u-1` with `finished: true` & `acpTurnId: "acp-77"`
            st.push_turn(json!({
                "turn_id": t_u1_state,
                "owner": owner,
                "parents": [],
                "next_seq": 1,
                "sealed": true,
                "body_verified": true,
                "hash_verified": true,
                "content": {
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "u-1",
                        "segmentId": format!("state:{t_u1}:{owner}:1")
                    },
                    "content": {
                        "format": "lody-message-state",
                        "version": 1,
                        "primaryTurnId": t_u1,
                        "patches": [
                            { "kind": "set", "path": [{ "key": "finished" }], "contentJson": "true" },
                            { "kind": "set", "path": [{ "key": "acpTurnId" }], "contentJson": "\"acp-77\"" }
                        ]
                    }
                }
            }));
            st.push_turn(user_turn(
                &t_u2_abandoned,
                &owner,
                "u-abandoned",
                "abandoned",
                "drop",
            ));
            // Unverified sealed turn -> MUST be excluded from billable count & index!
            let mut unverified =
                user_turn(&t_u3_unverified, &owner, "u-unverified", "handled", "bad");
            unverified["hash_verified"] = json!(false);
            st.push_turn(unverified);
            st.push_turn(user_turn(
                &t_u4_suppressed,
                &owner,
                "u-suppressed",
                "pending",
                "unsent",
            ));
            st.push_turn(user_turn(&t_u5, &owner, "u-5", "handled", "latest user"));
            st.push_turn(json!({
                "turn_id": t_a1,
                "owner": owner,
                "parents": [],
                "next_seq": 1,
                "sealed": true,
                "body_verified": true,
                "hash_verified": true,
                "content": {
                    "lodyHistory": {
                        "version": "1",
                        "kind": "message",
                        "businessId": "a-1",
                        "segmentId": "primary"
                    },
                    "content": {
                        "id": "a-1",
                        "role": "assistant",
                        "userTurnId": "u-5",
                        "status": "handled",
                        "finished": true,
                        "items": [{ "type": "text", "text": "assistant reply" }]
                    }
                }
            }));
        }

        let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
        let ws = WorkspaceId("ws-apis".to_string());
        let sid = SessionId("s-apis".to_string());
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

        // Suppress `t_u4_suppressed` via `lody_mc_supp_v1`.
        upsert_unconfirmed_upload(
            &roost,
            &UnconfirmedUploadRecord {
                physical_turn_id: t_u4_suppressed.clone(),
                kind: Some("user_turn".to_string()),
                business_id: Some("u-suppressed".to_string()),
                item_index: None,
                request_id: None,
                outcome_hash: None,
                last_error_403: false,
                created_at_ms: 1_000,
            },
        )
        .await
        .expect("suppress u-4");

        // 1. find_roost_turn_by_id MUST apply `lody_mc_st_v1` patches!
        let found_u1 =
            find_roost_turn_by_id(&ns, &ws, &sid, "u-1", RoostReadSync::LocalOnly, false, None)
                .await
                .expect("find u-1")
                .expect("u-1 exists");
        assert_eq!(found_u1.entry["finished"], json!(true));
        assert_eq!(found_u1.entry["acpTurnId"], json!("acp-77"));

        // 2. find_latest_roost_user_turn finds `u-5` behind assistant turn `a-1`.
        let latest_user =
            find_latest_roost_user_turn(&ns, &ws, &sid, RoostReadSync::LocalOnly, false, None)
                .await
                .expect("find latest user")
                .expect("latest user exists");
        assert_eq!(latest_user["id"], json!("u-5"));

        // 3. count_roost_billable_user_turns counts ONLY `u-1` and `u-5` (excludes abandoned,
        // unverified sealed, suppressed, and assistant turns!), and recalculates when suppression clears!
        let billable_cache = RoostBillableCountCache::new();
        let count_suppressed = count_roost_billable_user_turns(
            &ns,
            &ws,
            &sid,
            RoostReadSync::LocalOnly,
            false,
            None,
            Some(&billable_cache),
        )
        .await
        .expect("count with suppression");
        assert_eq!(count_suppressed, 2);

        clear_room_unconfirmed_uploads(&roost, &HashSet::new())
            .await
            .expect("clear suppression");
        let count_after_clear = count_roost_billable_user_turns(
            &ns,
            &ws,
            &sid,
            RoostReadSync::LocalOnly,
            false,
            None,
            Some(&billable_cache),
        )
        .await
        .expect("count after clear");
        assert_eq!(count_after_clear, 3);

        // 4. read_full_roost_history returns all non-abandoned/verified visible turns including state patches!
        let full = read_full_roost_history(&ns, &ws, &sid, RoostReadSync::LocalOnly, false, None)
            .await
            .expect("full history");
        let ids: Vec<&str> = full.iter().filter_map(|e| e["id"].as_str()).collect();
        assert!(ids.contains(&"u-1"));
        assert!(ids.contains(&"u-5"));
        assert!(ids.contains(&"a-1"));
        assert!(!ids.contains(&"u-unverified"));

        srv.abort();
    }

    fn mk_primary_turn(
        tid: &str,
        owner: &str,
        sealed: bool,
        verified: bool,
        biz: &str,
        role: &str,
        status: &str,
    ) -> Value {
        json!({
            "turn_id": tid,
            "owner": owner,
            "parents": [],
            "next_seq": 1,
            "sealed": sealed,
            "body_verified": verified,
            "hash_verified": verified,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": biz,
                    "segmentId": "primary"
                },
                "content": {
                    "id": biz,
                    "role": role,
                    "status": status,
                    "timestamp": "2026-12-18T00:00:00Z",
                    "items": [{ "type": "text", "text": biz }]
                }
            }
        })
    }

    #[tokio::test]
    async fn frame_budget_invalid_patch_halves_without_reset_and_scan_uses_adaptive_limit() {
        let state = Arc::new(Mutex::new(MockRoostState::new()));
        let t1 = "01900000000000000000000000000001";
        let t2 = "01900000000000000000000000000002";
        let t3 = "01900000000000000000000000000003";
        let t4 = "01900000000000000000000000000004";
        let t5 = "01900000000000000000000000000005";
        {
            let mut st = state.lock();
            st.push_turn(mk_primary_turn(
                t1, "owner1", true, true, "u-early", "user", "handled",
            ));
            st.push_turn(mk_primary_turn(
                t2,
                "owner1",
                true,
                true,
                "a-1",
                "assistant",
                "handled",
            ));
        }

        let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
        let ws = WorkspaceId("ws-budget".to_string());
        let sid = SessionId("s-budget".to_string());
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));

        let meta1 = ensure_client_roost_index_caught_up(&roost, false)
            .await
            .expect("initial catchup");
        assert_eq!(meta1.event_cursor, 2);
        assert_ne!(meta1.generation, 0);

        // Append more turns AND enforce frame budget cap (<= 2) on `Events` and `IndexScan`.
        {
            let mut st = state.lock();
            st.push_turn(mk_primary_turn(
                t3,
                "owner1",
                true,
                true,
                "a-2",
                "assistant",
                "handled",
            ));
            st.push_turn(mk_primary_turn(
                t4,
                "owner1",
                true,
                true,
                "a-3",
                "assistant",
                "handled",
            ));
            st.push_turn(mk_primary_turn(
                t5,
                "owner1",
                true,
                true,
                "a-4",
                "assistant",
                "handled",
            ));
            st.max_events_limit = Some(2);
            st.max_scan_limit = Some(2);
        }

        // Frame-budget InvalidPatch at cursor=2 (< stream_cursor=5) MUST halve page_limit without
        // resetting derived tables (preserving `meta1.generation` and advancing cleanly to cursor 5).
        let meta2 = ensure_client_roost_index_caught_up(&roost, false)
            .await
            .expect("halves page_limit cleanly without infinite reset");
        assert_eq!(meta2.event_cursor, 5);
        assert_eq!(
            meta2.generation, meta1.generation,
            "frame-budget InvalidPatch must NOT wipe/reset index generation"
        );

        // `find_latest_roost_user_turn` must continue scanning past halved `used_limit == 2` pages
        // to find `u-early` (at t1 behind 4 assistant turns t2..t5).
        let latest =
            find_latest_roost_user_turn(&ns, &ws, &sid, RoostReadSync::LocalOnly, false, None)
                .await
                .expect("find latest user across halved pages")
                .expect("u-early must be found");
        assert_eq!(latest["id"], json!("u-early"));

        srv.abort();
    }

    #[tokio::test]
    async fn repeated_event_changed_downgrade_and_room_reset_generation_invalidate_index_and_cache()
    {
        let state = Arc::new(Mutex::new(MockRoostState::new()));
        let t1 = "01900000000000000000000000000011";
        let t2 = "01900000000000000000000000000012";
        {
            let mut st = state.lock();
            // Initially unsealed valid user primary `u-1` and valid user primary `u-2`.
            st.push_turn(mk_primary_turn(
                t1, "owner1", false, true, "u-1", "user", "handled",
            ));
            st.push_turn(mk_primary_turn(
                t2, "owner1", true, true, "u-2", "user", "handled",
            ));
        }

        let (client, srv) = spawn_mock_roost_server(Arc::clone(&state));
        let ws = WorkspaceId("ws-downgrade".to_string());
        let sid = SessionId("s-downgrade".to_string());
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        let roost = ns.roost(crate::rooms::session_roost_id(&ws, &sid));
        let cache = RoostBillableCountCache::new();

        let count_initial = count_roost_billable_user_turns(
            &ns,
            &ws,
            &sid,
            RoostReadSync::LocalOnly,
            false,
            None,
            Some(&cache),
        )
        .await
        .expect("initial count");
        assert_eq!(count_initial, 2);

        // Mutate `t1` into an unverified seal (`sealed=true, body_verified=false`) and emit Event::Changed!
        {
            let mut st = state.lock();
            st.turns_oldest_first[0] =
                mk_primary_turn(t1, "owner1", true, false, "u-1", "user", "handled");
            let next_c = st.max_cursor() + 1;
            st.events.push((next_c, t1.to_string()));
        }

        let count_after_downgrade = count_roost_billable_user_turns(
            &ns,
            &ws,
            &sid,
            RoostReadSync::LocalOnly,
            false,
            None,
            Some(&cache),
        )
        .await
        .expect("count after downgrade");
        assert_eq!(
            count_after_downgrade, 1,
            "downgraded unverified-seal primary must be removed from biz/turn index and billable count"
        );
        let biz_u1 = read_biz_entries_batch(&roost, &["u-1".to_string()])
            .await
            .expect("read biz u-1");
        assert!(
            biz_u1
                .get("u-1")
                .is_none_or(|b| b.primary_turn_ids.is_empty()),
            "u-1 primary_turn_ids must be pruned on Invalid downgrade: {biz_u1:?}"
        );

        // Simulate room reset/compaction: cursor shrinks below stored cursor (3 -> 2), then grows
        // back to cursor 3 with 3 valid user turns -> new random `generation` busts cache at same cursor!
        let meta_before_reset = ensure_client_roost_index_caught_up(&roost, false)
            .await
            .expect("meta before reset");
        {
            let mut st = state.lock();
            st.turns_oldest_first.clear();
            st.events.clear();
            st.push_turn(mk_primary_turn(
                t1, "owner1", true, true, "u-a", "user", "handled",
            ));
            st.push_turn(mk_primary_turn(
                t2, "owner1", true, true, "u-b", "user", "handled",
            ));
        }
        let meta_after_reset = ensure_client_roost_index_caught_up(&roost, false)
            .await
            .expect("reset rebuilds derived tables");
        assert_ne!(
            meta_after_reset.generation, meta_before_reset.generation,
            "room reset must regenerate McIndexMeta::generation"
        );
        // Push a 3rd user turn so event_cursor == 3 (identical to pre-reset cursor!) with count == 3.
        {
            let mut st = state.lock();
            let t3 = "01900000000000000000000000000013";
            st.push_turn(mk_primary_turn(
                t3, "owner1", true, true, "u-c", "user", "handled",
            ));
        }
        let count_same_cursor = count_roost_billable_user_turns(
            &ns,
            &ws,
            &sid,
            RoostReadSync::LocalOnly,
            false,
            None,
            Some(&cache),
        )
        .await
        .expect("count at same cursor after reset");
        assert_eq!(
            count_same_cursor, 3,
            "fresh index generation must prevent stale cache hit at identical event_cursor=3"
        );

        srv.abort();
    }
}
