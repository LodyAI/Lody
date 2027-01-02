//! Local-only durable owed-dispatch records (`qst:` / `crt:` alongside existing `disp:` in
//! `lody_mc_supp_v1`), per-session index directory (`pending-roost-dispatches/`), and Desktop Next
//! display-visibility filtering for own non-403 unconfirmed uploads.
//!
//! Storage guarantees:
//! - `qst:<sha256(logical_id)>` and `crt:<sha256(logical_id)>` live in the existing local-only
//!   `lody_mc_supp_v1` Roost index table (never synced, encrypted at rest with the same SQLCipher
//!   namespace key as all other session data).
//! - `pending-roost-dispatches/` stores one small JSON file per session, named
//!   `<sha256(workspace_id + "\0" + session_id)>.json` and containing ONLY
//!   `{ "version": 1, "workspace_id": "...", "session_id": "..." }`.
//! - Ordering: create index file -> persist message & owed record; clear owed record -> under the
//!   per-session lock verify zero in-flight writes and zero remaining owed records -> remove index
//!   file. Corrupt index files are logged and renamed aside without blocking sibling sessions.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::RoostIndexPut;
use loro_repo_client::{ReadMode, RoostHandle};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::roost_index_client::{
    DISP_PREFIX, DISP_PREFIX_END, MAX_CAS_KEYS, MC_IDX_SUPP_TABLE, PendingRoostDispatchRecord,
    UnconfirmedUploadRecord, cas_index, decode_index_json, disp_key, encode_json_bytes,
    index_entry, index_key, index_read_batch, index_scan_all_range, load_burned_primaries,
    load_pending_roost_dispatches, load_unconfirmed_uploads, read_turn_entries_batch, sha256_bytes,
    supp_key, upsert_unconfirmed_upload,
};
use crate::session_sync_roost::{RoostReadError, fetch_roost_turns_batch};

pub(crate) const OWED_DISPATCH_DIR_NAME: &str = "pending-roost-dispatches";
const OWED_ENTRY_VERSION: u32 = 1;

pub(crate) const QST_PREFIX: &[u8] = b"qst:";
pub(crate) const QST_PREFIX_END: &[u8] = b"qst;";
pub(crate) const CRT_PREFIX: &[u8] = b"crt:";
pub(crate) const CRT_PREFIX_END: &[u8] = b"crt;";

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Local-only owed queue timestamp publish record stored in `lody_mc_supp_v1` under
/// `qst:<sha256(logical_turn_id)>`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct PendingQueueStampRecord {
    pub logical_turn_id: String,
    #[serde(default)]
    pub created_at_ms: i64,
}

/// Local-only owed `:meta` row creation record stored in `lody_mc_supp_v1` under
/// `crt:<sha256(logical_turn_id)>`. Encrypted at rest by the namespace's SQLCipher DB.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct PendingCreateRowRecord {
    pub logical_turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub physical_turn_id: Option<String>,
    #[serde(default)]
    pub created_at_ms: i64,
    #[serde(default)]
    pub meta_fields: BTreeMap<String, Value>,
}

/// Minimal per-session index file content inside `pending-roost-dispatches/<sha256>.json`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct OwedSessionFileEntry {
    pub version: u32,
    pub workspace_id: String,
    pub session_id: String,
}

pub(crate) fn qst_key(logical_turn_id: &str) -> Vec<u8> {
    let digest = sha256_bytes(logical_turn_id.as_bytes());
    let mut key = Vec::with_capacity(QST_PREFIX.len().saturating_add(digest.len()));
    key.extend_from_slice(QST_PREFIX);
    key.extend_from_slice(&digest);
    key
}

pub(crate) fn crt_key(logical_turn_id: &str) -> Vec<u8> {
    let digest = sha256_bytes(logical_turn_id.as_bytes());
    let mut key = Vec::with_capacity(CRT_PREFIX.len().saturating_add(digest.len()));
    key.extend_from_slice(CRT_PREFIX);
    key.extend_from_slice(&digest);
    key
}

/// Builds a `RoostIndexPut` for `disp:<sha256(logical_id)>` so it commits in the exact same
/// SQLite transaction as `CreateOnce + SealOnce`.
pub(crate) fn pending_dispatch_index_put(
    record: &PendingRoostDispatchRecord,
) -> PortResult<RoostIndexPut> {
    let mut normalized = record.clone();
    normalized.physical_turn_id = normalized
        .physical_turn_id
        .map(|tid| tid.to_ascii_lowercase())
        .filter(|tid| !tid.is_empty());
    let key = disp_key(&normalized.logical_turn_id);
    let bytes = serde_json::to_vec(&normalized)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    Ok(RoostIndexPut {
        table: MC_IDX_SUPP_TABLE.to_string(),
        key_b64: STANDARD.encode(key),
        value_b64: STANDARD.encode(bytes),
        once_key_b64: None,
        emit_event: false,
    })
}

/// Builds a `RoostIndexPut` for `crt:<sha256(logical_id)>` so it commits in the exact same
/// SQLite transaction as `CreateOnce + SealOnce`.
pub(crate) fn pending_create_row_index_put(
    record: &PendingCreateRowRecord,
) -> PortResult<RoostIndexPut> {
    let mut normalized = record.clone();
    normalized.physical_turn_id = normalized
        .physical_turn_id
        .map(|tid| tid.to_ascii_lowercase())
        .filter(|tid| !tid.is_empty());
    let key = crt_key(&normalized.logical_turn_id);
    let bytes = serde_json::to_vec(&normalized)
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    Ok(RoostIndexPut {
        table: MC_IDX_SUPP_TABLE.to_string(),
        key_b64: STANDARD.encode(key),
        value_b64: STANDARD.encode(bytes),
        once_key_b64: None,
        emit_event: false,
    })
}

pub(crate) async fn load_pending_queue_stamps(
    roost: &RoostHandle,
) -> Result<Vec<PendingQueueStampRecord>, RoostReadError> {
    let rows = index_scan_all_range(
        roost,
        MC_IDX_SUPP_TABLE,
        Some(QST_PREFIX),
        Some(QST_PREFIX_END),
    )
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (_k, v) in rows {
        out.push(decode_index_json::<PendingQueueStampRecord>(
            &v,
            MC_IDX_SUPP_TABLE,
        )?);
    }
    out.sort_by(|a, b| {
        a.created_at_ms
            .cmp(&b.created_at_ms)
            .then_with(|| a.logical_turn_id.cmp(&b.logical_turn_id))
    });
    Ok(out)
}

pub(crate) async fn upsert_pending_queue_stamp(
    roost: &RoostHandle,
    record: &PendingQueueStampRecord,
) -> Result<(), RoostReadError> {
    let key = qst_key(&record.logical_turn_id);
    let bytes = encode_json_bytes(record)?;
    let committed = cas_index(
        roost,
        Vec::new(),
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, Some(&bytes))],
    )
    .await?;
    if !committed {
        return Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "unconditional pending_queue_stamp upsert did not commit",
        )));
    }
    Ok(())
}

pub(crate) async fn remove_pending_queue_stamp(
    roost: &RoostHandle,
    logical_turn_id: &str,
) -> Result<(), RoostReadError> {
    let key = qst_key(logical_turn_id);
    let committed = cas_index(
        roost,
        Vec::new(),
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, None)],
    )
    .await?;
    if !committed {
        return Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "unconditional pending_queue_stamp remove did not commit",
        )));
    }
    Ok(())
}

pub(crate) async fn load_pending_create_rows(
    roost: &RoostHandle,
) -> Result<Vec<PendingCreateRowRecord>, RoostReadError> {
    let rows = index_scan_all_range(
        roost,
        MC_IDX_SUPP_TABLE,
        Some(CRT_PREFIX),
        Some(CRT_PREFIX_END),
    )
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (_k, v) in rows {
        let mut rec = decode_index_json::<PendingCreateRowRecord>(&v, MC_IDX_SUPP_TABLE)?;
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

pub(crate) async fn upsert_pending_create_row(
    roost: &RoostHandle,
    record: &PendingCreateRowRecord,
) -> Result<(), RoostReadError> {
    let mut normalized = record.clone();
    normalized.physical_turn_id = normalized
        .physical_turn_id
        .map(|tid| tid.to_ascii_lowercase())
        .filter(|tid| !tid.is_empty());
    let key = crt_key(&normalized.logical_turn_id);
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
            "unconditional pending_create_row upsert did not commit",
        )));
    }
    Ok(())
}

pub(crate) async fn remove_pending_create_row(
    roost: &RoostHandle,
    logical_turn_id: &str,
) -> Result<(), RoostReadError> {
    let key = crt_key(logical_turn_id);
    let committed = cas_index(
        roost,
        Vec::new(),
        vec![index_entry(MC_IDX_SUPP_TABLE, &key, None)],
    )
    .await?;
    if !committed {
        return Err(RoostReadError::Port(PortError::new(
            PortErrorKind::Conflict,
            "unconditional pending_create_row remove did not commit",
        )));
    }
    Ok(())
}

/// Returns `true` if `lody_mc_supp_v1` holds an un-cleared `disp:`, `qst:`, or `crt:` record for
/// `logical_turn_id`. Used by the unified cloud receipt evaluator so inputs with owed `:meta`
/// publication never prematurely report `Accepted` without host-seen evidence.
pub(crate) async fn has_pending_owed_publish_for_input(
    roost: &RoostHandle,
    logical_turn_id: &str,
) -> Result<bool, RoostReadError> {
    let keys = [
        index_key(MC_IDX_SUPP_TABLE, &disp_key(logical_turn_id)),
        index_key(MC_IDX_SUPP_TABLE, &qst_key(logical_turn_id)),
        index_key(MC_IDX_SUPP_TABLE, &crt_key(logical_turn_id)),
    ];
    let rows = index_read_batch(roost, &keys).await?;
    Ok(rows.into_iter().any(|opt| opt.is_some()))
}

/// Reads the local-only `crt:<sha256(logical_turn_id)>` record if present.
pub(crate) async fn load_pending_create_row_for_input(
    roost: &RoostHandle,
    logical_turn_id: &str,
) -> Result<Option<PendingCreateRowRecord>, RoostReadError> {
    let key = index_key(MC_IDX_SUPP_TABLE, &crt_key(logical_turn_id));
    let rows = index_read_batch(roost, &[key]).await?;
    let Some(bytes) = rows.into_iter().next().flatten() else {
        return Ok(None);
    };
    let mut rec = decode_index_json::<PendingCreateRowRecord>(&bytes, MC_IDX_SUPP_TABLE)?;
    rec.physical_turn_id = rec
        .physical_turn_id
        .map(|tid| tid.to_ascii_lowercase())
        .filter(|tid| !tid.is_empty());
    Ok(Some(rec))
}

/// Returns `true` if `roost` still holds any `disp:`, `qst:`, `crt:`, or non-403 `supp:` record.
pub(crate) async fn has_remaining_retryable_owed_records(
    roost: &RoostHandle,
) -> Result<bool, RoostReadError> {
    if !load_pending_roost_dispatches(roost).await?.is_empty() {
        return Ok(true);
    }
    if !load_pending_queue_stamps(roost).await?.is_empty() {
        return Ok(true);
    }
    if !load_pending_create_rows(roost).await?.is_empty() {
        return Ok(true);
    }
    let unconfirmed = load_unconfirmed_uploads(roost).await?;
    Ok(unconfirmed.iter().any(|rec| !rec.last_error_403))
}

/// Removes ALL `disp:`, `qst:`, and `crt:` records from `lody_mc_supp_v1` for one session
/// (used on logout, workspace detach/removal, account switch, and device revocation).
pub(crate) async fn clear_all_owed_records_for_session(
    roost: &RoostHandle,
) -> Result<usize, RoostReadError> {
    let mut keys_to_delete = Vec::new();
    for (start, end) in [
        (DISP_PREFIX, DISP_PREFIX_END),
        (QST_PREFIX, QST_PREFIX_END),
        (CRT_PREFIX, CRT_PREFIX_END),
    ] {
        let rows = index_scan_all_range(roost, MC_IDX_SUPP_TABLE, Some(start), Some(end)).await?;
        for (k, _) in rows {
            keys_to_delete.push(index_entry(MC_IDX_SUPP_TABLE, &k, None));
        }
    }
    let count = keys_to_delete.len();
    for chunk in keys_to_delete.chunks(MAX_CAS_KEYS) {
        let committed = cas_index(roost, Vec::new(), chunk.to_vec()).await?;
        if !committed {
            return Err(RoostReadError::Port(PortError::new(
                PortErrorKind::Conflict,
                "unconditional owed records clear did not commit",
            )));
        }
    }
    Ok(count)
}

/// Marks matching `supp:` records with `last_error_403 = true` when a background push receives a
/// definitive server rejection (403 / WriteBlocked / Terminal) so Desktop Next stops displaying
/// those messages as "sending".
pub(crate) async fn mark_unconfirmed_uploads_rejected_403(
    roost: &RoostHandle,
    physical_turn_ids: &HashSet<String>,
    business_ids: &HashSet<String>,
) -> Result<usize, RoostReadError> {
    let existing = load_unconfirmed_uploads(roost).await?;
    let mut updated = 0usize;
    let mut seen_phys = HashSet::new();
    for mut rec in existing {
        let phys_lower = rec.physical_turn_id.to_ascii_lowercase();
        seen_phys.insert(phys_lower.clone());
        if rec.last_error_403 {
            continue;
        }
        let matched = physical_turn_ids.contains(&phys_lower)
            || rec
                .business_id
                .as_deref()
                .is_some_and(|biz| business_ids.contains(biz));
        if matched {
            rec.last_error_403 = true;
            upsert_unconfirmed_upload(roost, &rec).await?;
            updated += 1;
        }
    }
    // Also persist a 403 tombstone for any rejected physical turn whose `supp:` row had not been
    // created yet (e.g. crash between seal and `RoostPendingUploadTracker::begin`).
    for phys in physical_turn_ids {
        let phys_lower = phys.to_ascii_lowercase();
        if phys_lower.is_empty() || seen_phys.contains(&phys_lower) {
            continue;
        }
        let tombstone = UnconfirmedUploadRecord {
            physical_turn_id: phys_lower,
            kind: Some("user_turn".to_string()),
            last_error_403: true,
            ..Default::default()
        };
        upsert_unconfirmed_upload(roost, &tombstone).await?;
        updated += 1;
    }
    Ok(updated)
}

/// Returns `true` when an unconfirmed-upload record represents this client's own pending user
/// message that should remain visible in Desktop Next history as `status: "pending"` rather than
/// being hidden (`last_error_403`, burned primaries, non-own turns, and non-user turns stay hidden).
fn is_visible_own_unconfirmed_user_turn(
    rec: &UnconfirmedUploadRecord,
    burned_physical_ids: &HashSet<String>,
    turn_owner_hex: Option<&str>,
    local_owner_hex: Option<&str>,
) -> bool {
    if rec.last_error_403 {
        return false;
    }
    if !matches!(rec.kind.as_deref(), Some("user_turn" | "initial_turn")) {
        return false;
    }
    let phys_lower = rec.physical_turn_id.to_ascii_lowercase();
    if burned_physical_ids.contains(&phys_lower) {
        return false;
    }
    let (Some(local_owner), Some(turn_owner)) = (local_owner_hex, turn_owner_hex) else {
        return false;
    };
    !local_owner.is_empty() && turn_owner.eq_ignore_ascii_case(local_owner)
}

/// Point-reads `lody_mc_supp_v1` for `turn_ids` and returns ONLY the physical turn IDs that MUST
/// be hidden from Desktop Next history display.
///
/// - Fast path: if zero queried IDs have a `supp:` record, returns empty immediately (zero extra
///   reads or table scans).
/// - Own non-403, non-burned `user_turn` / `initial_turn` records are NOT hidden so they render
///   as sending via their existing `status: "pending"`.
/// - 403-rejected (`last_error_403`), burned primaries, non-own turns, malformed records, and
///   non-user turns (`state:*`, `permission_response`, etc.) remain hidden.
pub(crate) async fn next_hidden_suppressed(
    roost: &RoostHandle,
    turn_ids: &[String],
    known_owners: &HashMap<String, String>,
    local_owner_hex: Option<&str>,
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
    let keys: Vec<_> = unique
        .iter()
        .map(|tid| index_key(MC_IDX_SUPP_TABLE, &supp_key(tid)))
        .collect();
    let vals = index_read_batch(roost, &keys).await?;

    let mut matched_rows: Vec<(String, Vec<u8>)> = Vec::new();
    for (tid, val_opt) in unique.into_iter().zip(vals) {
        if let Some(bytes) = val_opt {
            matched_rows.push((tid, bytes));
        }
    }
    if matched_rows.is_empty() {
        return Ok(HashSet::new());
    }

    let local_owner = local_owner_hex
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);

    let mut hidden = HashSet::new();
    let mut candidates: Vec<(String, UnconfirmedUploadRecord)> = Vec::new();
    for (tid, bytes) in matched_rows {
        let Ok(mut rec) = decode_index_json::<UnconfirmedUploadRecord>(&bytes, MC_IDX_SUPP_TABLE)
        else {
            hidden.insert(tid);
            continue;
        };
        rec.physical_turn_id = tid.clone();
        if rec.last_error_403
            || !matches!(rec.kind.as_deref(), Some("user_turn" | "initial_turn"))
            || local_owner.is_none()
        {
            hidden.insert(tid);
            continue;
        }
        candidates.push((tid, rec));
    }
    if candidates.is_empty() {
        return Ok(hidden);
    }

    let burned_physical_ids: HashSet<String> = load_burned_primaries(roost)
        .await?
        .into_iter()
        .map(|b| b.physical_turn_id.to_ascii_lowercase())
        .collect();

    let mut owners: HashMap<String, String> = HashMap::new();
    let mut need_owner: Vec<String> = Vec::new();
    for (tid, _) in &candidates {
        if let Some(owner) = known_owners
            .get(tid)
            .map(String::as_str)
            .filter(|s| !s.is_empty())
        {
            owners.insert(tid.clone(), owner.to_ascii_lowercase());
        } else {
            need_owner.push(tid.clone());
        }
    }
    if !need_owner.is_empty() {
        if let Ok(idx_rows) = read_turn_entries_batch(roost, &need_owner).await {
            for (tid, info) in idx_rows {
                if !info.owner_hex.is_empty() {
                    owners.insert(
                        tid.to_ascii_lowercase(),
                        info.owner_hex.to_ascii_lowercase(),
                    );
                }
            }
        }
        let still_missing: Vec<String> = need_owner
            .into_iter()
            .filter(|tid| !owners.contains_key(tid))
            .collect();
        if !still_missing.is_empty()
            && let Ok(raw_turns) =
                fetch_roost_turns_batch(roost, still_missing, ReadMode::LocalOnly).await
        {
            for (tid, raw) in raw_turns {
                if !raw.owner_hex.is_empty() {
                    owners.insert(tid.to_ascii_lowercase(), raw.owner_hex.to_ascii_lowercase());
                }
            }
        }
    }

    for (tid, rec) in candidates {
        let turn_owner = owners.get(&tid).map(String::as_str);
        if !is_visible_own_unconfirmed_user_turn(
            &rec,
            &burned_physical_ids,
            turn_owner,
            local_owner.as_deref(),
        ) {
            hidden.insert(tid);
        }
    }
    Ok(hidden)
}

/// Scans `lody_mc_supp_v1` and returns ONLY the physical turn IDs that must be hidden from
/// Desktop Next display (same visibility contract as [`next_hidden_suppressed`]).
pub(crate) async fn load_hidden_suppressed_turn_ids(
    roost: &RoostHandle,
    local_owner_hex: Option<&str>,
) -> Result<HashSet<String>, RoostReadError> {
    let records = load_unconfirmed_uploads(roost).await?;
    if records.is_empty() {
        return Ok(HashSet::new());
    }
    let ids: Vec<String> = records
        .into_iter()
        .map(|r| r.physical_turn_id.to_ascii_lowercase())
        .collect();
    next_hidden_suppressed(roost, &ids, &HashMap::new(), local_owner_hex).await
}

// ---------------------------------------------------------------------------
// Per-session `pending-roost-dispatches/` index directory
// ---------------------------------------------------------------------------

pub(crate) fn owed_session_filename(ws: &WorkspaceId, sid: &SessionId) -> String {
    let mut hasher = Sha256::new();
    hasher.update(ws.0.as_bytes());
    hasher.update([0u8]);
    hasher.update(sid.0.as_bytes());
    format!("{}.json", hex::encode(hasher.finalize()))
}

#[cfg(unix)]
fn set_dir_mode_0700(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    drop(fs::set_permissions(path, fs::Permissions::from_mode(0o700)));
}

#[cfg(not(unix))]
fn set_dir_mode_0700(_path: &Path) {}

#[cfg(unix)]
fn set_file_mode_0600(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    drop(fs::set_permissions(path, fs::Permissions::from_mode(0o600)));
}

#[cfg(not(unix))]
fn set_file_mode_0600(_path: &Path) {}

fn write_atomic_json(dir: &Path, final_path: &Path, payload: &[u8]) -> PortResult<()> {
    fs::create_dir_all(dir).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("create owed dispatch dir: {err}"),
        )
    })?;
    set_dir_mode_0700(dir);
    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".tmp.{}.{seq}", std::process::id());
    let tmp_path = dir.join(tmp_name);
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp_path)
        .map_err(|err| {
            PortError::new(
                PortErrorKind::Internal,
                format!("create owed dispatch temp file: {err}"),
            )
        })?;
    set_file_mode_0600(&tmp_path);
    if let Err(err) = file.write_all(payload).and_then(|()| file.sync_all()) {
        drop(fs::remove_file(&tmp_path));
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!("write owed dispatch temp file: {err}"),
        ));
    }
    drop(file);
    if let Err(err) = fs::rename(&tmp_path, final_path) {
        drop(fs::remove_file(&tmp_path));
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!("rename owed dispatch file: {err}"),
        ));
    }
    set_file_mode_0600(final_path);
    Ok(())
}

fn rename_corrupt_file(path: &Path, now_ms: u64) {
    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let target = path.with_file_name(format!("{file_name}.corrupt.{now_ms}.{seq}"));
    if let Err(err) = fs::rename(path, &target) {
        lody_telemetry::tracing::warn!(
            path = %path.display(),
            target = %target.display(),
            error = %err,
            "failed to rename corrupt pending-roost-dispatches entry"
        );
    }
}

/// RAII guard keeping an owed session index file pinned while its message + owed record are being
/// persisted so concurrent background cleanup cannot delete the newly created index file.
pub(crate) struct OwedWriteGuard {
    index: Arc<OwedSessionIndex>,
    key: (WorkspaceId, SessionId),
}

impl Drop for OwedWriteGuard {
    fn drop(&mut self) {
        let mut counts = self.index.in_flight_writes.lock();
        if let Some(count) = counts.get_mut(&self.key) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                counts.remove(&self.key);
            }
        }
    }
}

type SessionLockMap = HashMap<(WorkspaceId, SessionId), Weak<tokio::sync::Mutex<()>>>;

/// Per-session directory index (`<scoped_data_dir>/pending-roost-dispatches/`) tracking sessions
/// that may have pending `disp:`, `qst:`, `crt:`, or unconfirmed `supp:` work.
pub(crate) struct OwedSessionIndex {
    dir: Mutex<Option<PathBuf>>,
    session_locks: Mutex<SessionLockMap>,
    in_flight_writes: Mutex<HashMap<(WorkspaceId, SessionId), usize>>,
}

impl OwedSessionIndex {
    pub(crate) fn new() -> Self {
        Self {
            dir: Mutex::new(None),
            session_locks: Mutex::new(HashMap::new()),
            in_flight_writes: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn set_scoped_data_dir(&self, scoped_data_dir: Option<&Path>) {
        *self.dir.lock() = scoped_data_dir.map(|d| d.join(OWED_DISPATCH_DIR_NAME));
    }

    pub(crate) fn dir_path(&self) -> Option<PathBuf> {
        self.dir.lock().clone()
    }

    pub(crate) fn per_session_lock(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.session_locks.lock();
        locks.retain(|_, weak| weak.strong_count() > 0);
        let key = (ws.clone(), sid.clone());
        if let Some(existing) = locks.get(&key).and_then(Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        lock
    }

    /// Creates the per-session index file FIRST under the per-session lock and holds an
    /// [`OwedWriteGuard`] until the caller finishes persisting the message and owed record.
    pub(crate) async fn begin_session_write(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<OwedWriteGuard> {
        let key = (ws.clone(), sid.clone());
        let lock = self.per_session_lock(ws, sid);
        let _guard = lock.lock().await;
        {
            let mut counts = self.in_flight_writes.lock();
            *counts.entry(key.clone()).or_insert(0) += 1;
        }
        let write_guard = OwedWriteGuard {
            index: Arc::clone(self),
            key,
        };
        if let Some(dir) = self.dir_path() {
            let entry = OwedSessionFileEntry {
                version: OWED_ENTRY_VERSION,
                workspace_id: ws.0.clone(),
                session_id: sid.0.clone(),
            };
            let payload = serde_json::to_vec(&entry)
                .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
            let path = dir.join(owed_session_filename(ws, sid));
            write_atomic_json(&dir, &path, &payload)?;
        }
        Ok(write_guard)
    }

    /// Deletes the per-session index file ONLY after re-checking under the per-session lock that
    /// no concurrent send is in flight and zero owed records remain in `lody_mc_supp_v1`.
    pub(crate) async fn maybe_remove_session(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        roost: &RoostHandle,
    ) -> bool {
        let lock = self.per_session_lock(ws, sid);
        let _guard = lock.lock().await;
        let key = (ws.clone(), sid.clone());
        if self.in_flight_writes.lock().get(&key).copied().unwrap_or(0) > 0 {
            return false;
        }
        match has_remaining_retryable_owed_records(roost).await {
            Ok(false) => {}
            Ok(true) | Err(_) => return false,
        }
        let Some(dir) = self.dir_path() else {
            return true;
        };
        let path = dir.join(owed_session_filename(ws, sid));
        match fs::remove_file(&path) {
            Ok(()) => true,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    session_id = %sid.0,
                    path = %path.display(),
                    error = %err,
                    "failed to remove owed session index file"
                );
                false
            }
        }
    }

    /// Lists all valid `(WorkspaceId, SessionId)` pairs in `pending-roost-dispatches/`.
    /// Corrupt files are logged and renamed aside without affecting sibling sessions.
    pub(crate) fn list_all(&self, now_ms: u64) -> Vec<(WorkspaceId, SessionId)> {
        let Some(dir) = self.dir_path() else {
            return Vec::new();
        };
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    dir = %dir.display(),
                    error = %err,
                    "failed to read pending-roost-dispatches dir"
                );
                return Vec::new();
            }
        };
        let mut out = Vec::new();
        for item in entries {
            let Ok(entry) = item else {
                continue;
            };
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if name.starts_with(".tmp.") || name.contains(".corrupt.") || !name.ends_with(".json") {
                continue;
            }
            let raw = match fs::read(&path) {
                Ok(bytes) => bytes,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        path = %path.display(),
                        error = %err,
                        "unreadable pending-roost-dispatches file; renaming aside"
                    );
                    rename_corrupt_file(&path, now_ms);
                    continue;
                }
            };
            let parsed = match serde_json::from_slice::<OwedSessionFileEntry>(&raw) {
                Ok(v) => v,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        path = %path.display(),
                        error = %err,
                        "corrupt pending-roost-dispatches JSON; renaming aside"
                    );
                    rename_corrupt_file(&path, now_ms);
                    continue;
                }
            };
            let ws = WorkspaceId(parsed.workspace_id);
            let sid = SessionId(parsed.session_id);
            if parsed.version != OWED_ENTRY_VERSION
                || ws.0.trim().is_empty()
                || sid.0.trim().is_empty()
                || owed_session_filename(&ws, &sid) != name
            {
                lody_telemetry::tracing::warn!(
                    path = %path.display(),
                    version = parsed.version,
                    "invalid pending-roost-dispatches metadata or hash mismatch; renaming aside"
                );
                rename_corrupt_file(&path, now_ms);
                continue;
            }
            out.push((ws, sid));
        }
        out.sort_by(|a, b| a.0.0.cmp(&b.0.0).then_with(|| a.1.0.cmp(&b.1.0)));
        out.dedup();
        out
    }

    pub(crate) fn list_for_workspace(
        &self,
        workspace_id: &WorkspaceId,
        now_ms: u64,
    ) -> Vec<SessionId> {
        self.list_all(now_ms)
            .into_iter()
            .filter_map(|(ws, sid)| (&ws == workspace_id).then_some(sid))
            .collect()
    }

    /// Removes all index files belonging to `workspace_id` and returns their session IDs so callers
    /// can also wipe `lody_mc_supp_v1` records for those sessions.
    pub(crate) fn remove_workspace_files(
        &self,
        workspace_id: &WorkspaceId,
        now_ms: u64,
    ) -> Vec<SessionId> {
        let sessions = self.list_for_workspace(workspace_id, now_ms);
        if let Some(dir) = self.dir_path() {
            for sid in &sessions {
                let path = dir.join(owed_session_filename(workspace_id, sid));
                drop(fs::remove_file(&path));
            }
        }
        sessions
    }

    /// Removes ALL index files in `pending-roost-dispatches/` (including any stray/corrupt files)
    /// and returns all valid `(WorkspaceId, SessionId)` pairs so callers can also wipe their
    /// `lody_mc_supp_v1` records.
    pub(crate) fn remove_all_files(&self, now_ms: u64) -> Vec<(WorkspaceId, SessionId)> {
        let entries = self.list_all(now_ms);
        if let Some(dir) = self.dir_path()
            && let Ok(read_dir) = fs::read_dir(&dir)
        {
            for item in read_dir.flatten() {
                let path = item.path();
                if path.is_file() {
                    drop(fs::remove_file(&path));
                }
            }
        }
        entries
    }
}

#[cfg(test)]
#[path = "owed_dispatch_tests.rs"]
pub(crate) mod tests;
