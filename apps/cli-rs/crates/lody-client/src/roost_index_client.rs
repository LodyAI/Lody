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
use tokio_util::sync::CancellationToken;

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
pub(crate) const MAX_CAS_KEYS: usize = 500;
const MAX_CAS_RETRIES: usize = 8;
const STEP_MAX_ATTEMPTS: usize = 16;
/// Bounded event budget per explicit catch-up step for Cloud non-tail paging.
pub(crate) const NEXT_CATCH_UP_MAX_EVENTS: usize = 512;
const SCAN_PAGE_LIMIT: usize = 500;
const NEXT_INDEX_MAX_EVENTS: u64 = 64;

pub(crate) const SUPP_PREFIX: &[u8] = b"supp:";
pub(crate) const SUPP_PREFIX_END: &[u8] = b"supp;";
const BURN_PREFIX: &[u8] = b"burn:";
const BURN_PREFIX_END: &[u8] = b"burn;";
pub(crate) const DISP_PREFIX: &[u8] = b"disp:";
pub(crate) const DISP_PREFIX_END: &[u8] = b"disp;";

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
    /// `true` once the compensating `supersession` turn retiring `physical_turn_id` has been
    /// durably sealed into local SQLite Roost (`P0-1`). While `false`, unconfirmed-upload drain
    /// MUST NEVER push or un-suppress `physical_turn_id`.
    #[serde(default)]
    pub supersession_sealed: bool,
}

/// Durable pending `:meta` activation record for Roost `manageMessageQueue(send)` after transient
/// upload timeout/503, stored in `lody_mc_supp_v1` under `disp:<sha256(logical_id)>` so recovery
/// converges across reconnects and app restarts without stranding `pending` turns (`P1-4`).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct PendingRoostDispatchRecord {
    pub logical_turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub physical_turn_id: Option<String>,
    #[serde(default)]
    pub created_at_ms: i64,
    /// Optional `:s:<sid>.mq` item identifier still awaiting CAS removal before `[doc]`/`[:meta]`
    /// publication (handles Step B/C `remove_mq_item_doc_cas` CAS exhaustion safely).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mq_item_id: Option<String>,
    /// Optional `burn:<sha256(burned_mq_key)>` key to clear only after `mq_item_id` removal commits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub burned_mq_key: Option<String>,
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

pub(crate) fn sha256_bytes(input: &[u8]) -> Vec<u8> {
    Sha256::digest(input).to_vec()
}

pub(crate) fn supp_key(physical_turn_id: &str) -> Vec<u8> {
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

pub(crate) fn disp_key(logical_turn_id: &str) -> Vec<u8> {
    let digest = sha256_bytes(logical_turn_id.as_bytes());
    let mut key = Vec::with_capacity(DISP_PREFIX.len().saturating_add(digest.len()));
    key.extend_from_slice(DISP_PREFIX);
    key.extend_from_slice(&digest);
    key
}

pub(crate) fn index_key(table: &str, key: &[u8]) -> RoostIndexKey {
    RoostIndexKey {
        table: table.to_string(),
        key_b64: STANDARD.encode(key),
    }
}

pub(crate) fn index_entry(table: &str, key: &[u8], value: Option<&[u8]>) -> RoostIndexEntry {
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

pub(crate) fn encode_json_bytes<T: Serialize>(value: &T) -> Result<Vec<u8>, RoostReadError> {
    serde_json::to_vec(value)
        .map_err(|e| RoostReadError::Port(PortError::new(PortErrorKind::Internal, e.to_string())))
}

#[derive(Debug, thiserror::Error)]
#[error("malformed derived Roost index")]
pub(crate) struct CorruptIndex;

pub(crate) fn decode_index_json<T: DeserializeOwned>(
    bytes: &[u8],
    table: &str,
) -> Result<T, RoostReadError> {
    serde_json::from_slice(bytes).map_err(|e| {
        let error = PortError::new(
            PortErrorKind::Internal,
            format!("corrupt client roost index entry in {table}: {e}"),
        );
        RoostReadError::Port(if DERIVED_TABLES.contains(&table) {
            error.with_source(CorruptIndex)
        } else {
            error
        })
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

pub(crate) async fn index_read_batch(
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

pub(crate) async fn index_scan_all_range(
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

pub(crate) async fn cas_index(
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
pub(crate) async fn reset_derived_tables_and_cursor(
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

fn parse_valid_meta(bytes: &[u8], encrypted: bool) -> Option<McIndexMeta> {
    let parsed = serde_json::from_slice::<McIndexMeta>(bytes).ok()?;
    (parsed.version == MC_IDX_VERSION
        && parsed.encrypted == encrypted
        && !parsed.rebuilding
        && parsed.generation != 0)
        .then_some(parsed)
}

fn parse_events_page(ev_val: &Value) -> Result<(&[Value], u64, bool), RoostReadError> {
    let events = ev_val
        .get("events")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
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
    // Older local adapters omit this hint. Coverage is verified against
    // the individual cursors and, on a bounded seek, the observed stream head.
    let has_more = ev_val
        .get("has_more")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Ok((events, next_cursor, has_more))
}

/// Applies one page of `RoostQuery::Events` rows against the existing derived MC index tables
/// and returns all dirty table writes (excluding `lody_mc_meta_v1`).
async fn build_index_batch_changes(
    roost: &RoostHandle,
    encrypted: bool,
    events: &[Value],
    bounded: bool,
) -> Result<Option<Vec<RoostIndexEntry>>, RoostReadError> {
    let mut unique_turn_ids = Vec::new();
    let mut seen_turn_ids = HashSet::new();
    for item in events {
        let change = item.get("change").unwrap_or(&serde_json::Value::Null);
        match change.get("kind").and_then(Value::as_str) {
            Some("changed") => {
                let Some(tid) = change
                    .get("turn_id")
                    .and_then(Value::as_str)
                    .filter(|s| crate::rpc::roost_write::is_hex_bytes(s, 16))
                else {
                    if bounded {
                        return Ok(None);
                    }
                    continue;
                };
                let lower = tid.to_ascii_lowercase();
                if seen_turn_ids.insert(lower.clone()) {
                    unique_turn_ids.push(lower);
                }
            }
            // Neither event mutates the replicated turn projection.
            Some("rejected" | "index_changed") => {}
            _ if bounded => return Ok(None),
            _ => {}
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
            // A tail seek cannot certify this event. The full replay path
            // retains its existing handling of no-longer-readable turns.
            if bounded {
                return Ok(None);
            }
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
                // A single event can expand into thousands of references. Stop
                // before loading those keys, not just at the eventual CAS.
                if bounded
                    && sup_targets_to_load.len().saturating_add(supersedes.len()) >= MAX_CAS_KEYS
                {
                    return Ok(None);
                }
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

    if bounded
        && unique_turn_ids.len()
            + sup_targets_to_load.len()
            + needed_biz.len()
            + needed_state_primaries.len()
            + needed_perm_assts.len()
            + needed_reply_users.len()
            >= MAX_CAS_KEYS
    {
        return Ok(None);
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

    Ok(Some(data_changes))
}

#[derive(Clone, Copy)]
enum UpdateMode {
    /// Full catch-up for existing local callers (`ensure_client_roost_index_caught_up`).
    Full,
    /// Single small atomic probe for tail opens (`advance_next_index_for_mode`
    /// and the opt-in partial step variant `advance_next_index_tail_step`).
    Tail { target: u64, allow_partial: bool },
    /// Budgeted, yielding catch-up step for Cloud non-tail paging.
    Step {
        target: u64,
        max_events: usize,
        allow_reset: bool,
    },
}

/// Outcome of a single bounded `Step` catch-up attempt. Distinguishes durable
/// forward progress from zero-progress contention or exhaustion so callers
/// never blindly retry stalled steps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum StepOutcome {
    Ready,
    Progressed { cursor: u64, reset: bool },
}

enum UpdateOutcome {
    Done(McIndexMeta),
    Progressed { cursor: u64, reset: bool },
    Stopped,
}

impl UpdateMode {
    const fn is_tail(self) -> bool {
        matches!(self, Self::Tail { .. })
    }

    const fn is_step(self) -> bool {
        matches!(self, Self::Step { .. })
    }
}

fn step_budget_stop(
    committed_events: u64,
    cursor: u64,
    reset: bool,
) -> Result<UpdateOutcome, RoostReadError> {
    if committed_events > 0 {
        Ok(UpdateOutcome::Progressed { cursor, reset })
    } else {
        Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "cloud_roost_index_budget_exhausted",
        )))
    }
}

fn check_step_cancelled(cancel: Option<&CancellationToken>) -> Result<(), RoostReadError> {
    if cancel.is_some_and(CancellationToken::is_cancelled) {
        return Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "cloud_roost_cancelled",
        )));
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
/// - Skips unverified sealed turns (`!body_verified`, and `!hash_verified` in encrypted mode or on
///   root turns; plaintext partial-ancestor turns with `body_verified && !parents.is_empty()` are
///   indexed while keeping `hash_verified = false`).
/// - Handles out-of-order supersession via `McTurnKind::Tombstone` (`superseded: true`),
///   propagating to `biz.superseded_turn_ids` when the target primary arrives.
/// - Chunks CAS writes to `<= 500` keys with `MAX_CAS_RETRIES = 8`.
/// - Propagates `RepoError::ReceiveHalted` verbatim.
pub(crate) async fn ensure_client_roost_index_caught_up(
    roost: &RoostHandle,
    encrypted: bool,
) -> Result<McIndexMeta, RoostReadError> {
    match update_index(roost, encrypted, UpdateMode::Full, None).await? {
        UpdateOutcome::Done(meta) => Ok(meta),
        UpdateOutcome::Progressed { .. } | UpdateOutcome::Stopped => {
            Err(RoostReadError::Port(PortError::new(
                PortErrorKind::Conflict,
                "client roost index CAS retry budget exhausted",
            )))
        }
    }
}

/// With a verified local stream head, a tail read may advance an existing
/// plaintext index by one contiguous page and one atomic CAS. Never initialize,
/// reset, split a write or chase a moving target in this mode.
pub(crate) async fn advance_next_index(
    roost: &RoostHandle,
    target: u64,
) -> Result<bool, RoostReadError> {
    advance_next_index_for_mode(roost, target, false).await
}

/// The caller passes the mode of the authenticated, attached Roost room.
/// A metadata header for the opposite mode is never used or repaired here.
pub(crate) async fn advance_next_index_for_mode(
    roost: &RoostHandle,
    target: u64,
    encrypted: bool,
) -> Result<bool, RoostReadError> {
    Ok(matches!(
        update_index(
            roost,
            encrypted,
            UpdateMode::Tail {
                target,
                allow_partial: false,
            },
            None,
        )
        .await?,
        UpdateOutcome::Done(_)
    ))
}

/// Opt-in tail probe for local plaintext latest-page reads. Preserves
/// `advance_next_index` when caught up or within `NEXT_INDEX_MAX_EVENTS`, and
/// for an existing healthy non-zero index lagging further behind
/// (`0 < cursor < target`) advances at most one contiguous page via a single
/// atomic CAS while still returning `Ok(false)` until caught up to `target`
/// (including when a same-generation sibling commits that same partial page).
pub(crate) async fn advance_next_index_tail_step(
    roost: &RoostHandle,
    target: u64,
) -> Result<bool, RoostReadError> {
    Ok(matches!(
        update_index(
            roost,
            false,
            UpdateMode::Tail {
                target,
                allow_partial: true,
            },
            None,
        )
        .await?,
        UpdateOutcome::Done(_)
    ))
}

/// Advances the derived Roost index by at most `max_events` contiguous events,
/// yielding between committed pages and stopping promptly when `cancel` fires.
/// Allows at most one derived-table reset when `allow_reset` is true and
/// returns an error (never `Progressed`) on zero-progress conflicts or exhaustion.
pub(crate) async fn advance_index_step_for_mode(
    roost: &RoostHandle,
    target: u64,
    encrypted: bool,
    max_events: usize,
    allow_reset: bool,
    cancel: &CancellationToken,
) -> Result<StepOutcome, RoostReadError> {
    match update_index(
        roost,
        encrypted,
        UpdateMode::Step {
            target,
            max_events: max_events.max(1),
            allow_reset,
        },
        Some(cancel),
    )
    .await?
    {
        UpdateOutcome::Done(_) => Ok(StepOutcome::Ready),
        UpdateOutcome::Progressed { cursor, reset } => {
            Ok(StepOutcome::Progressed { cursor, reset })
        }
        UpdateOutcome::Stopped => Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "cloud_roost_index_cas_exhausted",
        ))),
    }
}

pub(crate) async fn read_index_header(
    roost: &RoostHandle,
) -> Result<Option<Vec<u8>>, RoostReadError> {
    Ok(
        index_read_batch(roost, &[index_key(MC_IDX_META_TABLE, MC_IDX_META_KEY)])
            .await?
            .into_iter()
            .next()
            .flatten(),
    )
}

/// Returns the durable committed `event_cursor` when a valid, non-fenced
/// index header matching `encrypted` is present.
pub(crate) async fn read_valid_index_cursor(
    roost: &RoostHandle,
    encrypted: bool,
) -> Result<Option<u64>, RoostReadError> {
    Ok(read_index_header(roost)
        .await?
        .as_deref()
        .and_then(|raw| parse_valid_meta(raw, encrypted))
        .map(|meta| meta.event_cursor))
}

async fn update_index(
    roost: &RoostHandle,
    encrypted: bool,
    mode: UpdateMode,
    cancel: Option<&CancellationToken>,
) -> Result<UpdateOutcome, RoostReadError> {
    let mut did_cursor_reset = false;
    let mut step_attempts: usize = 0;
    let mut committed_events: u64 = 0;
    let mut step_budget = match mode {
        UpdateMode::Step { max_events, .. } => max_events.max(1),
        UpdateMode::Full | UpdateMode::Tail { .. } => usize::MAX,
    };
    'cas_retry: for _attempt in 0..MAX_CAS_RETRIES {
        check_step_cancelled(cancel)?;
        let raw = read_index_header(roost).await?;
        let valid = raw.as_deref().and_then(|v| parse_valid_meta(v, encrypted));
        let (mut meta, mut expected_meta_bytes) = match (valid, raw) {
            (Some(parsed), bytes) => (parsed, bytes),
            (None, _) if mode.is_tail() => return Ok(UpdateOutcome::Stopped),
            (None, Some(bytes)) => {
                if let UpdateMode::Step { allow_reset, .. } = mode
                    && (!allow_reset || did_cursor_reset)
                {
                    return Err(RoostReadError::Port(PortError::new(
                        PortErrorKind::Conflict,
                        "cloud_roost_index_reset_exhausted",
                    )));
                }
                let Some((clean_meta, clean_bytes)) =
                    reset_derived_tables_and_cursor(roost, encrypted, Some(bytes)).await?
                else {
                    if mode.is_step() {
                        step_attempts = step_attempts.saturating_add(1);
                        if step_attempts >= STEP_MAX_ATTEMPTS {
                            return step_budget_stop(committed_events, 0, did_cursor_reset);
                        }
                    }
                    continue 'cas_retry;
                };
                if mode.is_step() {
                    did_cursor_reset = true;
                }
                (clean_meta, Some(clean_bytes))
            }
            (None, None) => (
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
        let mut page_limit = match mode {
            UpdateMode::Full => EVENTS_PAGE_LIMIT,
            UpdateMode::Tail {
                target,
                allow_partial,
            } => match target.checked_sub(meta.event_cursor) {
                Some(0) => return Ok(UpdateOutcome::Done(meta)),
                Some(lag) if lag <= NEXT_INDEX_MAX_EVENTS => lag as usize,
                Some(_) if allow_partial && meta.event_cursor > 0 => NEXT_INDEX_MAX_EVENTS as usize,
                _ => return Ok(UpdateOutcome::Stopped),
            },
            UpdateMode::Step {
                target,
                allow_reset,
                ..
            } => match target.checked_sub(meta.event_cursor) {
                Some(0) => return Ok(UpdateOutcome::Done(meta)),
                Some(lag) => {
                    if step_budget == 0 {
                        return step_budget_stop(
                            committed_events,
                            meta.event_cursor,
                            did_cursor_reset,
                        );
                    }
                    let capped = usize::try_from(lag).unwrap_or(usize::MAX);
                    EVENTS_PAGE_LIMIT.min(step_budget).min(capped)
                }
                None => {
                    if allow_reset
                        && !did_cursor_reset
                        && read_roost_event_cursor(roost).await? < meta.event_cursor
                    {
                        let Some((clean_meta, clean_bytes)) =
                            reset_derived_tables_and_cursor(roost, encrypted, expected_meta_bytes)
                                .await?
                        else {
                            step_attempts = step_attempts.saturating_add(1);
                            if step_attempts >= STEP_MAX_ATTEMPTS {
                                return step_budget_stop(
                                    committed_events,
                                    meta.event_cursor,
                                    did_cursor_reset,
                                );
                            }
                            continue 'cas_retry;
                        };
                        did_cursor_reset = true;
                        meta = clean_meta;
                        expected_meta_bytes = Some(clean_bytes);
                        let capped = usize::try_from(target).unwrap_or(usize::MAX);
                        if capped == 0 {
                            return Ok(UpdateOutcome::Done(meta));
                        }
                        EVENTS_PAGE_LIMIT.min(step_budget).min(capped)
                    } else {
                        return Err(RoostReadError::Port(PortError::new(
                            PortErrorKind::Conflict,
                            "cloud_roost_changed",
                        )));
                    }
                }
            },
        };
        loop {
            check_step_cancelled(cancel)?;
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
                    if mode.is_tail() {
                        return Ok(UpdateOutcome::Stopped);
                    }
                    // Distinguish cursor-ahead-of-stream (`meta.event_cursor > stream_cursor`)
                    // from frame-budget overflow (`Events` returns `InvalidPatch` for both!):
                    // reset derived tables ONLY when the cursor is genuinely ahead (capped to 1
                    // reset per call, and forbidden in `Step` when `allow_reset` is false);
                    // otherwise halve `page_limit` so large pages never spin.
                    let step_allows_reset = match mode {
                        UpdateMode::Step { allow_reset, .. } => allow_reset,
                        UpdateMode::Full | UpdateMode::Tail { .. } => true,
                    };
                    if meta.event_cursor > 0 && !did_cursor_reset && step_allows_reset {
                        let stream_cursor = read_roost_event_cursor(roost).await?;
                        if meta.event_cursor > stream_cursor {
                            let Some((clean_meta, clean_bytes)) = reset_derived_tables_and_cursor(
                                roost,
                                encrypted,
                                expected_meta_bytes.clone(),
                            )
                            .await?
                            else {
                                if mode.is_step() {
                                    step_attempts = step_attempts.saturating_add(1);
                                    if step_attempts >= STEP_MAX_ATTEMPTS {
                                        return step_budget_stop(
                                            committed_events,
                                            meta.event_cursor,
                                            did_cursor_reset,
                                        );
                                    }
                                }
                                continue 'cas_retry;
                            };
                            did_cursor_reset = true;
                            meta = clean_meta;
                            expected_meta_bytes = Some(clean_bytes);
                            page_limit = match mode {
                                UpdateMode::Step { target, .. } => EVENTS_PAGE_LIMIT
                                    .min(step_budget)
                                    .min(usize::try_from(target).unwrap_or(usize::MAX)),
                                UpdateMode::Full | UpdateMode::Tail { .. } => EVENTS_PAGE_LIMIT,
                            };
                            continue;
                        }
                    }
                    if page_limit > 1 {
                        if mode.is_step() {
                            step_attempts = step_attempts.saturating_add(1);
                            if step_attempts >= STEP_MAX_ATTEMPTS {
                                return step_budget_stop(
                                    committed_events,
                                    meta.event_cursor,
                                    did_cursor_reset,
                                );
                            }
                        }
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

            let (events, next_cursor, has_more) = parse_events_page(&ev_val)?;
            // Both repair and live reads must prove continuity. In particular
            // an empty, nonterminal page must never skip a gap or spin.
            let mut cursor = meta.event_cursor;
            let contiguous = events.len() <= page_limit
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
                && (!events.is_empty() || !has_more);
            let event_count = events.len();
            let mut tail_caught_up = true;
            if let UpdateMode::Tail {
                target,
                allow_partial,
            } = mode
            {
                let full_tail = contiguous && !has_more && next_cursor == target;
                let partial_tail = allow_partial
                    && meta.event_cursor > 0
                    && target.saturating_sub(meta.event_cursor) > NEXT_INDEX_MAX_EVENTS
                    && contiguous
                    && !events.is_empty()
                    && next_cursor < target;
                if !full_tail && !partial_tail {
                    return Ok(UpdateOutcome::Stopped);
                }
                tail_caught_up = full_tail;
            } else if !contiguous {
                return Err(RoostReadError::Port(PortError::new(
                    PortErrorKind::Internal,
                    "roost events did not cover the requested interval",
                )));
            } else if events.is_empty() {
                return match mode {
                    UpdateMode::Step { target, .. } if meta.event_cursor == target => {
                        Ok(UpdateOutcome::Done(meta))
                    }
                    UpdateMode::Step { .. } => Err(RoostReadError::Port(PortError::new(
                        PortErrorKind::Conflict,
                        "cloud_roost_changed",
                    ))),
                    UpdateMode::Full | UpdateMode::Tail { .. } => Ok(UpdateOutcome::Done(meta)),
                };
            }
            let Some(mut data_changes) =
                build_index_batch_changes(roost, encrypted, events, mode.is_tail()).await?
            else {
                if mode.is_step() {
                    return Err(RoostReadError::Port(PortError::new(
                        PortErrorKind::Conflict,
                        "cloud_roost_index_incomplete",
                    )));
                }
                return Ok(UpdateOutcome::Stopped);
            };
            if mode.is_tail() && data_changes.len() >= MAX_CAS_KEYS {
                return Ok(UpdateOutcome::Stopped);
            }

            // Prefer fitting an entire Events page into a single `<= 500` atomic CAS batch.
            if data_changes.len().saturating_add(1) > MAX_CAS_KEYS && event_count > 1 {
                if mode.is_step() {
                    step_attempts = step_attempts.saturating_add(1);
                    if step_attempts >= STEP_MAX_ATTEMPTS {
                        return step_budget_stop(
                            committed_events,
                            meta.event_cursor,
                            did_cursor_reset,
                        );
                    }
                }
                page_limit = (event_count / 2).max(1);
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
                check_step_cancelled(cancel)?;
                data_changes.push(index_entry(
                    MC_IDX_META_TABLE,
                    MC_IDX_META_KEY,
                    Some(&new_meta_bytes),
                ));
                if !cas_index(roost, expected, data_changes).await? {
                    if mode.is_tail() {
                        // Never report a partial step as caught up even if a
                        // sibling committed the same generation and cursor.
                        if !tail_caught_up {
                            return Ok(UpdateOutcome::Stopped);
                        }
                        // A sibling window may have committed the same event
                        // page. Only accept that exact generation and cursor.
                        return Ok(read_index_header(roost)
                            .await?
                            .filter(|v| v == &new_meta_bytes)
                            .map_or(UpdateOutcome::Stopped, |_| {
                                UpdateOutcome::Done(candidate_meta)
                            }));
                    }
                    if mode.is_step() {
                        step_attempts = step_attempts.saturating_add(1);
                        if step_attempts >= STEP_MAX_ATTEMPTS {
                            return step_budget_stop(
                                committed_events,
                                meta.event_cursor,
                                did_cursor_reset,
                            );
                        }
                    }
                    continue 'cas_retry;
                }
                if let UpdateMode::Tail { target, .. } = mode {
                    lody_telemetry::tracing::debug!(
                        events = event_count,
                        from = meta.event_cursor,
                        to = next_cursor,
                        target,
                        caught_up = tail_caught_up,
                        "Next history index advanced"
                    );
                    return Ok(if tail_caught_up {
                        UpdateOutcome::Done(candidate_meta)
                    } else {
                        UpdateOutcome::Stopped
                    });
                }
            } else if mode.is_step() {
                // A single event exceeding `MAX_CAS_KEYS` cannot commit atomically.
                // Fail fast without laying a `rebuilding: true` fence or destroying
                // the existing valid index across repeated page retries.
                return Err(RoostReadError::Port(PortError::new(
                    PortErrorKind::CapabilityUnavailable,
                    "cloud_roost_index_atomic_limit",
                )));
            } else {
                // The first chunk and its fence commit together. Until the final
                // chunk publishes the new cursor, readers decline the index and
                // an interrupted writer can only be resumed by a guarded reset.
                // A fresh fence prevents a competing repair from reusing it.
                let fence = encode_json_bytes(&McIndexMeta {
                    rebuilding: true,
                    generation: fresh_index_generation()?,
                    ..meta
                })?;
                let fence_entry = index_entry(MC_IDX_META_TABLE, MC_IDX_META_KEY, Some(&fence));
                let mut guard = expected;
                let mut chunks = data_changes.chunks(MAX_CAS_KEYS - 1).enumerate().peekable();
                while let Some((position, chunk)) = chunks.next() {
                    let mut writes = chunk.to_vec();
                    if chunks.peek().is_none() {
                        writes.push(index_entry(
                            MC_IDX_META_TABLE,
                            MC_IDX_META_KEY,
                            Some(&new_meta_bytes),
                        ));
                    } else if position == 0 {
                        writes.push(fence_entry.clone());
                    }
                    if !cas_index(roost, guard, writes).await? {
                        continue 'cas_retry;
                    }
                    guard = vec![fence_entry.clone()];
                }
            }

            meta = candidate_meta;
            expected_meta_bytes = Some(new_meta_bytes);
            committed_events = committed_events.saturating_add(event_count as u64);
            if let UpdateMode::Step { target, .. } = mode {
                if next_cursor == target {
                    return Ok(UpdateOutcome::Done(meta));
                }
                if next_cursor > target {
                    return Err(RoostReadError::Port(PortError::new(
                        PortErrorKind::Conflict,
                        "cloud_roost_changed",
                    )));
                }
                step_budget = step_budget.saturating_sub(event_count);
                if step_budget == 0 {
                    return Ok(UpdateOutcome::Progressed {
                        cursor: next_cursor,
                        reset: did_cursor_reset,
                    });
                }
                tokio::task::yield_now().await;
                check_step_cancelled(cancel)?;
                let remaining = usize::try_from(target - next_cursor).unwrap_or(usize::MAX);
                page_limit = EVENTS_PAGE_LIMIT.min(step_budget).min(remaining);
            } else if page_limit < EVENTS_PAGE_LIMIT {
                page_limit = EVENTS_PAGE_LIMIT;
            }
            if !has_more {
                return match mode {
                    UpdateMode::Step { target, .. } if next_cursor == target => {
                        Ok(UpdateOutcome::Done(meta))
                    }
                    UpdateMode::Step { .. } => Err(RoostReadError::Port(PortError::new(
                        PortErrorKind::Conflict,
                        "cloud_roost_changed",
                    ))),
                    UpdateMode::Full | UpdateMode::Tail { .. } => Ok(UpdateOutcome::Done(meta)),
                };
            }
        }
    }
    Ok(UpdateOutcome::Stopped)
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

/// Batch-reads `lody_mc_turn_v1` entries keyed by lowercase 32-hex `turn_id`.
pub(crate) async fn read_turn_entries_batch(
    roost: &RoostHandle,
    turn_ids: &[String],
) -> Result<HashMap<String, McTurnIndex>, RoostReadError> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for tid in turn_ids {
        let lower = tid.to_ascii_lowercase();
        if !lower.is_empty() && seen.insert(lower.clone()) {
            unique.push(lower);
        }
    }
    if unique.is_empty() {
        return Ok(HashMap::new());
    }
    let keys: Vec<RoostIndexKey> = unique
        .iter()
        .map(|tid| index_key(MC_IDX_TURN_TABLE, tid.as_bytes()))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;
    let mut out = HashMap::new();
    for (tid, val_opt) in unique.into_iter().zip(vals) {
        if let Some(bytes) = val_opt {
            let entry = decode_index_json::<McTurnIndex>(&bytes, MC_IDX_TURN_TABLE)?;
            out.insert(tid, entry);
        }
    }
    Ok(out)
}

/// Batch-reads `lody_mc_reply_v1` assistant primary turn IDs keyed by `sha256(user_business_id)`.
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
            RoostReadError::Port(
                PortError::new(
                    PortErrorKind::Internal,
                    format!("non-utf8 turn key in {MC_IDX_TURN_TABLE}: {e}"),
                )
                .with_source(CorruptIndex),
            )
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
            RoostReadError::Port(
                PortError::new(
                    PortErrorKind::Internal,
                    format!("non-utf8 turn key in {MC_IDX_TURN_TABLE}: {e}"),
                )
                .with_source(CorruptIndex),
            )
        })?;
        let info = decode_index_json::<McTurnIndex>(&v, MC_IDX_TURN_TABLE)?;
        out.push((tid, info));
    }
    Ok(out)
}

/// Returns the current local Roost event cursor (cheap single query for cache keys).
pub(crate) async fn read_roost_event_cursor(roost: &RoostHandle) -> Result<u64, RoostReadError> {
    let data = read_roost_local_json(roost, RoostQuery::Changes).await?;
    data.get("cursor")
        .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
        .ok_or_else(|| {
            RoostReadError::Port(PortError::new(
                PortErrorKind::Internal,
                "roost changes response missing valid cursor",
            ))
        })
}

/// Point-reads suppression membership from `lody_mc_supp_v1` for the given physical
/// `turn_ids` without scanning the table. Returned IDs are lowercased.
pub(crate) async fn next_suppressed(
    roost: &RoostHandle,
    turn_ids: &[String],
) -> Result<HashSet<String>, RoostReadError> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for tid in turn_ids {
        let lower = tid.to_ascii_lowercase();
        if !lower.is_empty() && seen.insert(lower.clone()) {
            unique.push(lower);
        }
    }
    if unique.is_empty() {
        return Ok(HashSet::new());
    }
    let keys: Vec<RoostIndexKey> = unique
        .iter()
        .map(|tid| index_key(MC_IDX_SUPP_TABLE, &supp_key(tid)))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;
    let mut suppressed = HashSet::new();
    for (tid, val_opt) in unique.into_iter().zip(vals) {
        if val_opt.is_some() {
            suppressed.insert(tid);
        }
    }
    Ok(suppressed)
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

/// Forget only the requested input. A later 403 must win over a stale dismissal,
/// even if the network response races the local index scan.
pub(crate) async fn forget_unconfirmed_input(
    roost: &RoostHandle,
    input_id: &str,
    in_flight: impl Fn() -> HashSet<String>,
) -> Result<bool, RoostReadError> {
    let mut changed = false;
    for record in load_unconfirmed_uploads(roost).await? {
        if record.last_error_403
            || record.business_id.as_deref() != Some(input_id)
            || !matches!(
                record.kind.as_deref(),
                Some("user_turn" | "steer_turn" | "guide_turn" | "initial_turn")
            )
            || in_flight().contains(&record.physical_turn_id)
        {
            continue;
        }
        let key = supp_key(&record.physical_turn_id);
        let before = encode_json_bytes(&record)?;
        // A conflicting writer owns the updated record. Never retry with its new value.
        changed |= cas_index(
            roost,
            vec![index_entry(MC_IDX_SUPP_TABLE, &key, Some(&before))],
            vec![index_entry(MC_IDX_SUPP_TABLE, &key, None)],
        )
        .await?;
    }
    Ok(changed)
}

/// Clears all non-in-flight `UnconfirmedUpload` records for this room (test helper).
#[cfg(test)]
pub(crate) async fn clear_room_unconfirmed_uploads(
    roost: &RoostHandle,
    in_flight_turn_ids: &HashSet<String>,
) -> Result<usize, RoostReadError> {
    let existing: HashSet<String> = load_unconfirmed_uploads(roost)
        .await?
        .into_iter()
        .map(|rec| rec.physical_turn_id.to_ascii_lowercase())
        .collect();
    clear_room_unconfirmed_uploads_matching(roost, &existing, || in_flight_turn_ids.clone()).await
}

/// Clears `UnconfirmedUpload` records after a verified healthy push/outbox drain, strictly
/// restricted to `allowed_turn_ids` (IDs already suppressed *before* `sync_rooms` started) and
/// excluding live `in_flight_turn_ids` sampled *after* `load_unconfirmed_uploads().await` settles.
pub(crate) async fn clear_room_unconfirmed_uploads_matching<F>(
    roost: &RoostHandle,
    allowed_turn_ids: &HashSet<String>,
    sample_in_flight_turn_ids: F,
) -> Result<usize, RoostReadError>
where
    F: FnOnce() -> HashSet<String>,
{
    if allowed_turn_ids.is_empty() {
        return Ok(0);
    }
    let existing = load_unconfirmed_uploads(roost).await?;
    let unretired_burned: HashSet<String> = load_burned_primaries(roost)
        .await?
        .into_iter()
        .filter(|rec| !rec.supersession_sealed)
        .map(|rec| rec.physical_turn_id.to_ascii_lowercase())
        .collect();
    let in_flight_turn_ids = sample_in_flight_turn_ids();
    let to_delete: Vec<RoostIndexEntry> = existing
        .into_iter()
        .filter(|rec| {
            let lower = rec.physical_turn_id.to_ascii_lowercase();
            allowed_turn_ids.contains(&lower)
                && !in_flight_turn_ids.contains(&lower)
                && !unretired_burned.contains(&lower)
        })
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

/// A push drains the entire stream, including any rejected primary still waiting for retirement.
pub(crate) async fn roost_supersessions_sealed(
    roost: &RoostHandle,
) -> Result<bool, RoostReadError> {
    Ok(load_burned_primaries(roost)
        .await?
        .iter()
        .all(|rec| rec.supersession_sealed))
}

/// Loads all burned `CreateOnce` primary records from `lody_mc_supp_v1` (`P0-1`).
pub(crate) async fn load_burned_primaries(
    roost: &RoostHandle,
) -> Result<Vec<BurnedPrimaryRecord>, RoostReadError> {
    let rows = index_scan_all_range(
        roost,
        MC_IDX_SUPP_TABLE,
        Some(BURN_PREFIX),
        Some(BURN_PREFIX_END),
    )
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (_k, v) in rows {
        let mut rec = decode_index_json::<BurnedPrimaryRecord>(&v, MC_IDX_SUPP_TABLE)?;
        rec.physical_turn_id = rec.physical_turn_id.to_ascii_lowercase();
        rec.sealed_hash = rec.sealed_hash.to_ascii_lowercase();
        out.push(rec);
    }
    Ok(out)
}

/// Records a burned `CreateOnce` primary in `lody_mc_supp_v1` (`REQ-WRITE-07`).
pub(crate) async fn mark_burned_primary(
    roost: &RoostHandle,
    record: &BurnedPrimaryRecord,
) -> Result<(), RoostReadError> {
    let mut normalized = record.clone();
    normalized.physical_turn_id = normalized.physical_turn_id.to_ascii_lowercase();
    normalized.sealed_hash = normalized.sealed_hash.to_ascii_lowercase();
    let key = burn_key(&normalized.logical_turn_id);
    let bytes = encode_json_bytes(&normalized)?;
    // Compare the decoded rejection, but CAS against its actual bytes. Older records
    // can omit default fields or use a different JSON key order.
    let conflict = || {
        RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "burned_primary changed during write",
        ))
    };
    let expected = if normalized.supersession_sealed {
        let raw = index_read_batch(roost, &[index_key(MC_IDX_SUPP_TABLE, &key)])
            .await?
            .into_iter()
            .next()
            .flatten()
            .ok_or_else(conflict)?;
        let mut current = decode_index_json::<BurnedPrimaryRecord>(&raw, MC_IDX_SUPP_TABLE)?;
        current.physical_turn_id.make_ascii_lowercase();
        current.sealed_hash.make_ascii_lowercase();
        current.supersession_sealed = true;
        if current != normalized {
            return Err(conflict());
        }
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, Some(&raw))]
    } else {
        Vec::new()
    };
    let committed = cas_index(
        roost,
        expected,
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, Some(&bytes))],
    )
    .await?;
    if !committed {
        return Err(conflict());
    }
    Ok(())
}

/// Reads a burned primary record without removing it.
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
        if !record.supersession_sealed {
            return Err(RoostReadError::Port(PortError::new(
                PortErrorKind::Conflict,
                "cannot remove an unretired burned primary",
            )));
        }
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

/// Loads all durable pending Roost `:meta` dispatch records from `lody_mc_supp_v1`, deterministically
/// ordered by `(created_at_ms, logical_turn_id)`.
pub(crate) async fn load_pending_roost_dispatches(
    roost: &RoostHandle,
) -> Result<Vec<PendingRoostDispatchRecord>, RoostReadError> {
    let rows = index_scan_all_range(
        roost,
        MC_IDX_SUPP_TABLE,
        Some(DISP_PREFIX),
        Some(DISP_PREFIX_END),
    )
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (_k, v) in rows {
        let mut rec = decode_index_json::<PendingRoostDispatchRecord>(&v, MC_IDX_SUPP_TABLE)?;
        rec.physical_turn_id = rec
            .physical_turn_id
            .map(|tid| tid.to_ascii_lowercase())
            .filter(|tid| !tid.is_empty());
        out.push(rec);
    }
    out.sort_by(|a, b| {
        a.created_at_ms
            .cmp(&b.created_at_ms)
            .then_with(|| a.logical_turn_id.cmp(&b.logical_turn_id))
    });
    Ok(out)
}

/// Persists or updates one pending Roost `:meta` dispatch record in `lody_mc_supp_v1`.
pub(crate) async fn upsert_pending_roost_dispatch(
    roost: &RoostHandle,
    record: &PendingRoostDispatchRecord,
) -> Result<(), RoostReadError> {
    let mut normalized = record.clone();
    normalized.physical_turn_id = normalized
        .physical_turn_id
        .map(|tid| tid.to_ascii_lowercase())
        .filter(|tid| !tid.is_empty());
    let key = disp_key(&normalized.logical_turn_id);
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
            "unconditional pending_roost_dispatch upsert did not commit",
        )));
    }
    Ok(())
}

/// Removes one pending Roost `:meta` dispatch record from `lody_mc_supp_v1`.
pub(crate) async fn remove_pending_roost_dispatch(
    roost: &RoostHandle,
    logical_turn_id: &str,
) -> Result<(), RoostReadError> {
    let key = disp_key(logical_turn_id);
    let committed = cas_index(
        roost,
        Vec::new(),
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, None)],
    )
    .await?;
    if !committed {
        return Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "unconditional pending_roost_dispatch remove did not commit",
        )));
    }
    Ok(())
}

#[cfg(test)]
#[path = "roost_index_client_tests.rs"]
mod tests;
