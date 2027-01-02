//! Read-only recovery scan for unsynced content left by stable Lody in the
//! shared data directory (`loro-repo/<ws>/repo.sqlite3` and
//! `roost-history.sqlite3`).
//!
//! Invariants:
//! - Never writes, migrates, creates, or takes locks on any file in `data_dir`.
//!   SQLite sources are copied byte-for-byte into a private temp directory
//!   (rejecting symlinks and non-regular files) with before/after metadata
//!   checks so even WAL `-shm` or 0-byte `-wal` files are never created in
//!   `data_dir`.
//! - Never decrypts or reads encrypted workspaces; any encryption marker or
//!   corrupt `workspace_mode_pins.json` fails closed.
//! - Never leaks items belonging to another account or with unverifiable
//!   ownership.
//! - Isolates corruption per source and per session document/stream.

use crate::session_read::{loro_value_to_json, visit_session_meta_snapshot};
use chrono::DateTime;
use flock::{Flock, FormatConfig};
use loro::{LoroDoc, PeerID, VersionVector};
use loro_roost::storage::{SqliteStorage, Storage};
use loro_roost::sync::coverage::{COVERAGE_SPACE, closed_key, coverage_key};
use loro_roost::sync::registry::{RemoteRecord, RemoteRegistry};
use loro_roost::{
    Event, IndexKey, Origin, OwnerId, Store, StoreOptions, SystemClock, TurnId, TurnReadResult,
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tempfile::TempDir;

pub const SOURCE_LORO: &str = "loro";
pub const SOURCE_ROOST: &str = "roost";
pub const SYNC_STATE_UNSYNCED: &str = "unsynced";
pub const SYNC_STATE_UNKNOWN: &str = "unknown";

const ROOST_FILE: &str = "roost-history.sqlite3";
const ROOST_EVENT_PAGE: usize = 256;
const MAX_SNAPSHOT_RETRIES: usize = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StableSourceStatus {
    Absent,
    Clean,
    Found,
    SkippedEncrypted,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StableUnsyncedItem {
    pub source: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    pub entry_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp_ms: Option<u64>,
    pub text: String,
    pub sync_state: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StableSourceWarning {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StableSourceError {
    pub code: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StableSourceResult {
    pub status: StableSourceStatus,
    pub items: Vec<StableUnsyncedItem>,
    pub skipped_other_account: usize,
    pub skipped_unverified_account: usize,
    pub warnings: Vec<StableSourceWarning>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<StableSourceError>,
}

impl StableSourceResult {
    fn absent() -> Self {
        Self {
            status: StableSourceStatus::Absent,
            items: Vec::new(),
            skipped_other_account: 0,
            skipped_unverified_account: 0,
            warnings: Vec::new(),
            error: None,
        }
    }

    fn skipped_encrypted() -> Self {
        Self {
            status: StableSourceStatus::SkippedEncrypted,
            items: Vec::new(),
            skipped_other_account: 0,
            skipped_unverified_account: 0,
            warnings: Vec::new(),
            error: None,
        }
    }

    fn error(code: &str, detail: String) -> Self {
        Self {
            status: StableSourceStatus::Error,
            items: Vec::new(),
            skipped_other_account: 0,
            skipped_unverified_account: 0,
            warnings: Vec::new(),
            error: Some(StableSourceError {
                code: code.to_owned(),
                detail,
            }),
        }
    }

    fn finalize(mut self) -> Self {
        self.status = if self.error.is_some() {
            StableSourceStatus::Error
        } else if !self.items.is_empty() {
            StableSourceStatus::Found
        } else {
            StableSourceStatus::Clean
        };
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StableUnsyncedSources {
    pub loro: StableSourceResult,
    pub roost: StableSourceResult,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StableUnsyncedReport {
    pub workspace_id: String,
    pub account_id: String,
    pub sources: StableUnsyncedSources,
}

#[derive(Default)]
struct SessionMetaInfo {
    title: Option<String>,
    owner_user_id: Option<String>,
}

#[derive(PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified_ns: u128,
}

enum EncryptionCheck {
    Plaintext,
    Encrypted,
    PinCorrupt(String),
}

enum SnapshotOutcome {
    Absent,
    Copied(PathBuf),
    Failed { code: &'static str, detail: String },
}

/// Validates a workspace identifier before using it in any path lookup.
pub fn is_valid_recovery_workspace_id(workspace_id: &str) -> bool {
    !workspace_id.is_empty()
        && workspace_id.len() <= 128
        && workspace_id.trim() == workspace_id
        && workspace_id != "."
        && workspace_id != ".."
        && !workspace_id.contains("..")
        && workspace_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Scans `data_dir` strictly read-only for unsynced plaintext content belonging
/// to `(workspace_id, current_user_id)` across `loro-repo/<ws>/repo.sqlite3` and
/// `roost-history.sqlite3`.
pub fn scan_stable_unsynced(
    data_dir: &Path,
    workspace_id: &str,
    current_user_id: &str,
) -> StableUnsyncedReport {
    let make_report = |loro, roost| StableUnsyncedReport {
        workspace_id: workspace_id.to_owned(),
        account_id: current_user_id.to_owned(),
        sources: StableUnsyncedSources { loro, roost },
    };
    if !is_valid_recovery_workspace_id(workspace_id) || current_user_id.trim().is_empty() {
        return make_report(
            StableSourceResult::error("invalid_scope", "Invalid workspace or account".to_owned()),
            StableSourceResult::error("invalid_scope", "Invalid workspace or account".to_owned()),
        );
    }

    match check_workspace_encryption(data_dir, workspace_id) {
        EncryptionCheck::Encrypted => {
            return make_report(
                StableSourceResult::skipped_encrypted(),
                StableSourceResult::skipped_encrypted(),
            );
        }
        EncryptionCheck::PinCorrupt(detail) => {
            return make_report(
                StableSourceResult::error("encryption_pin_corrupt", detail.clone()),
                StableSourceResult::error("encryption_pin_corrupt", detail),
            );
        }
        EncryptionCheck::Plaintext => {}
    }

    let Ok(scratch) = TempDir::new() else {
        let detail = "Could not create temporary read snapshot directory".to_owned();
        return make_report(
            StableSourceResult::error("unreadable", detail.clone()),
            StableSourceResult::error("unreadable", detail),
        );
    };

    let (loro, meta_map) =
        scan_loro_source(data_dir, workspace_id, current_user_id, scratch.path());
    let roost = scan_roost_source(
        data_dir,
        workspace_id,
        current_user_id,
        &meta_map,
        scratch.path(),
    );
    make_report(loro, roost)
}

fn read_file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(_) => return None,
    };
    if !meta.file_type().is_file() {
        return None;
    }
    let modified_ns = match meta.modified() {
        Ok(t) => match t.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_nanos(),
            Err(_) => 0,
        },
        Err(_) => 0,
    };
    Some(FileStamp {
        len: meta.len(),
        modified_ns,
    })
}

fn is_symlink_error(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => meta.file_type().is_symlink() || !meta.file_type().is_file(),
        Err(_) => false,
    }
}

fn check_ancestor_symlink(path: &Path, stop_at: &Path) -> bool {
    let mut cur = path.parent();
    while let Some(dir) = cur {
        if let Ok(meta) = fs::symlink_metadata(dir)
            && meta.file_type().is_symlink()
        {
            return true;
        }
        if dir == stop_at {
            break;
        }
        cur = dir.parent();
    }
    false
}

fn copy_regular_file(src: &Path, dst: &Path) -> io::Result<()> {
    let mut input = File::open(src)?;
    let mut output = File::create(dst)?;
    let _copied = io::copy(&mut input, &mut output)?;
    Ok(())
}

fn snapshot_sqlite_to_temp(
    data_dir: &Path,
    source_db: &Path,
    scratch: &Path,
    temp_name: &str,
) -> SnapshotOutcome {
    if check_ancestor_symlink(source_db, data_dir) {
        return SnapshotOutcome::Failed {
            code: "symlink_rejected",
            detail: "Refusing to follow symlinked directory".to_owned(),
        };
    }
    match fs::symlink_metadata(source_db) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return SnapshotOutcome::Absent,
        Err(err) => {
            return SnapshotOutcome::Failed {
                code: "unreadable",
                detail: err.to_string(),
            };
        }
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return SnapshotOutcome::Failed {
                    code: "symlink_rejected",
                    detail: "Source database is not a regular file".to_owned(),
                };
            }
        }
    }

    let mut wal_os = source_db.as_os_str().to_owned();
    wal_os.push("-wal");
    let source_wal = PathBuf::from(wal_os);
    if is_symlink_error(&source_wal) {
        return SnapshotOutcome::Failed {
            code: "symlink_rejected",
            detail: "Source WAL file is a symlink or non-regular file".to_owned(),
        };
    }

    let dst_db = scratch.join(temp_name);
    let mut dst_wal_os = dst_db.as_os_str().to_owned();
    dst_wal_os.push("-wal");
    let dst_wal = PathBuf::from(dst_wal_os);

    for _attempt in 0..MAX_SNAPSHOT_RETRIES {
        let before_db = read_file_stamp(source_db);
        let before_wal = read_file_stamp(&source_wal);
        if before_db.is_none() {
            return SnapshotOutcome::Absent;
        }
        remove_temp_sqlite(&dst_db);
        if let Err(err) = copy_regular_file(source_db, &dst_db) {
            remove_temp_sqlite(&dst_db);
            return SnapshotOutcome::Failed {
                code: "unreadable",
                detail: err.to_string(),
            };
        }
        if let Some(ref wal_stamp) = before_wal
            && wal_stamp.len > 0
            && let Err(err) = copy_regular_file(&source_wal, &dst_wal)
        {
            remove_temp_sqlite(&dst_db);
            return SnapshotOutcome::Failed {
                code: "unreadable",
                detail: err.to_string(),
            };
        }
        let after_db = read_file_stamp(source_db);
        let after_wal = read_file_stamp(&source_wal);
        if before_db == after_db && before_wal == after_wal {
            return SnapshotOutcome::Copied(dst_db);
        }
    }

    remove_temp_sqlite(&dst_db);
    SnapshotOutcome::Failed {
        code: "in_use",
        detail: "Database changed continuously during read snapshot".to_owned(),
    }
}

fn remove_temp_sqlite(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let mut p = path.as_os_str().to_owned();
        p.push(suffix);
        if let Err(err) = fs::remove_file(&p)
            && err.kind() != io::ErrorKind::NotFound
        {
            lody_telemetry::tracing::debug!(error = %err, "temp snapshot cleanup failed");
        }
    }
}

fn check_workspace_encryption(data_dir: &Path, workspace_id: &str) -> EncryptionCheck {
    // 1. workspace_mode_pins.json (fail closed if corrupt or non-plaintext).
    let pins_path = data_dir.join("workspace_mode_pins.json");
    match fs::symlink_metadata(&pins_path) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return EncryptionCheck::PinCorrupt(err.to_string()),
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return EncryptionCheck::PinCorrupt(
                    "workspace_mode_pins.json is not a regular file".to_owned(),
                );
            }
            let bytes = match fs::read(&pins_path) {
                Ok(b) => b,
                Err(err) => return EncryptionCheck::PinCorrupt(err.to_string()),
            };
            let parsed: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(err) => return EncryptionCheck::PinCorrupt(err.to_string()),
            };
            if let Some(pin) = parsed
                .get("pins")
                .and_then(Value::as_object)
                .and_then(|pins| pins.get(workspace_id))
            {
                let mode = pin.get("mode").and_then(Value::as_str);
                if mode != Some("plaintext") {
                    return EncryptionCheck::Encrypted;
                }
            } else if let Some(entry) = parsed
                .get("entries")
                .and_then(Value::as_object)
                .and_then(|entries| entries.get(workspace_id))
            {
                let mode = entry
                    .get("mode")
                    .or_else(|| entry.get("contentMode"))
                    .and_then(Value::as_str);
                if mode != Some("plaintext") {
                    return EncryptionCheck::Encrypted;
                }
            }
        }
    }

    // 2. e2ee/<accountHash>/<workspaceId>/ directory presence.
    let e2ee_dir = data_dir.join("e2ee");
    if let Ok(accounts) = fs::read_dir(&e2ee_dir) {
        for account_entry in accounts.flatten() {
            let Ok(ft) = account_entry.file_type() else {
                continue;
            };
            if !ft.is_dir() {
                continue;
            }
            let ws_dir = account_entry.path().join(workspace_id);
            if fs::symlink_metadata(&ws_dir).is_ok() {
                return EncryptionCheck::Encrypted;
            }
        }
    }

    // 3. workspace-catalog.json and its encrypted sidecars.
    for sidecar in [
        "workspace-catalog.json.e2ee",
        "workspace-catalog.json.e2ee-invalid",
    ] {
        let p = data_dir.join(sidecar);
        if let Ok(bytes) = fs::read(&p)
            && let Ok(text) = std::str::from_utf8(&bytes)
            && text.contains(workspace_id)
        {
            return EncryptionCheck::Encrypted;
        }
    }
    let catalog_path = data_dir.join("workspace-catalog.json");
    if let Ok(bytes) = fs::read(&catalog_path)
        && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
        && let Some(items) = val
            .get("workspaces")
            .and_then(Value::as_array)
            .or_else(|| val.as_array())
    {
        for item in items {
            if item.get("id").and_then(Value::as_str) == Some(workspace_id)
                && let Some(mode) = item.get("contentMode").and_then(Value::as_str)
                && mode != "plaintext"
            {
                return EncryptionCheck::Encrypted;
            }
        }
    }

    EncryptionCheck::Plaintext
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    match conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [name],
        |_row| Ok(()),
    ) {
        Ok(()) => true,
        Err(_) => false,
    }
}

fn load_meta_sessions(conn: &Connection) -> HashMap<String, SessionMetaInfo> {
    let mut map = HashMap::new();
    if !table_exists(conn, "meta_snapshot") && !table_exists(conn, "meta_updates") {
        return map;
    }
    let query = "SELECT snapshot FROM (
        SELECT 0 AS part, id, snapshot FROM meta_snapshot
        UNION ALL
        SELECT 1 AS part, id, update_data AS snapshot FROM meta_updates
    ) ORDER BY part, id";
    let blobs: Vec<Vec<u8>> = match conn.prepare(query).and_then(|mut stmt| {
        stmt.query_map([], |row| row.get::<_, Vec<u8>>(0))?
            .collect::<Result<Vec<_>, _>>()
    }) {
        Ok(rows) => rows,
        Err(_) => return map,
    };
    if blobs.is_empty() {
        return map;
    }
    let Ok(mut flock) = Flock::create(FormatConfig::v1(), "recovery-reader") else {
        return map;
    };
    for blob in blobs {
        if blob.starts_with(b"FLK2") || blob.starts_with(b"FLOK") {
            if flock.import_file(blob.into()).is_err() {
                return map;
            }
        } else if let Ok(bundle) = serde_json::from_slice(&blob) {
            if flock.import_json(bundle).is_err() {
                return map;
            }
        } else {
            return map;
        }
    }
    let _visit = visit_session_meta_snapshot(&mut flock, &mut |session_id, fields| {
        let title = fields
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let owner_user_id = fields
            .get("userId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        map.insert(
            session_id.to_owned(),
            SessionMetaInfo {
                title,
                owner_user_id,
            },
        );
    });
    map
}

fn parse_timestamp_ms(val: Option<&Value>) -> Option<u64> {
    let val = val?;
    if let Some(n) = val.as_u64() {
        return Some(n);
    }
    if let Some(n) = val.as_i64()
        && n >= 0
    {
        return Some(n as u64);
    }
    if let Some(f) = val.as_f64()
        && f.is_finite()
        && f >= 0.0
    {
        return Some(f as u64);
    }
    if let Some(s) = val.as_str()
        && let Ok(dt) = DateTime::parse_from_rfc3339(s.trim())
    {
        let ms = dt.timestamp_millis();
        if ms >= 0 {
            return Some(ms as u64);
        }
    }
    None
}

fn extract_entry_text(entry: &Value) -> String {
    if let Some(items) = entry.get("items").and_then(Value::as_array) {
        let mut parts = Vec::new();
        for item in items {
            if let Some(t) = item.get("text").and_then(Value::as_str)
                && !t.is_empty()
            {
                parts.push(t);
            }
        }
        if !parts.is_empty() {
            return parts.join("\n");
        }
    }
    if let Some(content) = entry.get("content").and_then(Value::as_str) {
        return content.to_owned();
    }
    String::new()
}

fn entry_is_encrypted(entry: &Value) -> bool {
    entry.get("encrypted").and_then(Value::as_bool) == Some(true)
        || entry.get("e2ee").is_some()
        || entry.get("sealed").is_some()
}

fn check_entry_account(
    entry: &Value,
    session_meta: Option<&SessionMetaInfo>,
    current_user_id: &str,
    skipped_other: &mut usize,
    skipped_unverified: &mut usize,
) -> bool {
    if let Some(uid) = entry
        .get("userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if uid == current_user_id {
            return true;
        }
        *skipped_other += 1;
        return false;
    }
    if let Some(owner) = session_meta.and_then(|m| m.owner_user_id.as_deref()) {
        if owner == current_user_id {
            return true;
        }
        *skipped_other += 1;
        return false;
    }
    *skipped_unverified += 1;
    false
}

fn err_text<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

fn parse_version_vector(raw: &str) -> Result<VersionVector, String> {
    let val: Value = serde_json::from_str(raw).map_err(err_text)?;
    let Some(obj) = val.as_object() else {
        return Err("version vector is not an object".to_owned());
    };
    let mut vv = VersionVector::new();
    for (peer_raw, counter_val) in obj {
        let peer: PeerID = peer_raw.parse().map_err(|_| "invalid peer id".to_owned())?;
        let Some(counter) = counter_val.as_i64().filter(|c| *c >= 0) else {
            return Err("invalid counter".to_owned());
        };
        vv.insert(peer, counter as i32);
    }
    Ok(vv)
}

fn vv_covers(confirmed: &VersionVector, current: &VersionVector) -> bool {
    current.iter().all(|(peer, counter)| {
        *counter <= 0 || matches!(confirmed.get(peer), Some(&c) if c >= *counter)
    })
}

fn doc_history_entries(doc: &LoroDoc) -> Vec<Value> {
    match doc.get_by_str_path("history") {
        Some(value) => match loro_value_to_json(&value.get_deep_value()) {
            Value::Array(arr) => arr,
            _ => Vec::new(),
        },
        None => Vec::new(),
    }
}

enum CursorLookup {
    Confirmed(VersionVector),
    Corrupt(String),
    NoneWithOtherCursors,
    NoneNoCursors,
}

fn lookup_loro_cursor(
    conn: &Connection,
    doc_id: &str,
    has_any_remote_cursors: bool,
) -> CursorLookup {
    if !table_exists(conn, "doc_cursor_urls") || !table_exists(conn, "remote_cursors") {
        return CursorLookup::NoneNoCursors;
    }
    let urls: Vec<String> =
        match conn.prepare("SELECT stream_url FROM doc_cursor_urls WHERE doc_id = ?1") {
            Ok(mut stmt) => match stmt.query_map([doc_id], |row| row.get::<_, String>(0)) {
                Ok(iter) => iter.flatten().collect(),
                Err(err) => return CursorLookup::Corrupt(err.to_string()),
            },
            Err(err) => return CursorLookup::Corrupt(err.to_string()),
        };
    if urls.is_empty() {
        return if has_any_remote_cursors {
            CursorLookup::NoneWithOtherCursors
        } else {
            CursorLookup::NoneNoCursors
        };
    }

    let mut best: Option<(i64, VersionVector)> = None;
    let mut last_err: Option<String> = None;
    for url in urls {
        let row = conn.query_row(
            "SELECT server_lower_bound_version, updated_at_ms FROM remote_cursors WHERE stream_url = ?1",
            [&url],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        );
        match row {
            Ok((vv_json, updated_at)) => match parse_version_vector(&vv_json) {
                Ok(vv) => {
                    if best.as_ref().is_none_or(|(ts, _)| updated_at > *ts) {
                        best = Some((updated_at, vv));
                    }
                }
                Err(err) => last_err = Some(err),
            },
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                last_err = Some("cursor url missing remote_cursors row".to_owned());
            }
            Err(err) => last_err = Some(err.to_string()),
        }
    }
    if let Some((_, vv)) = best {
        return CursorLookup::Confirmed(vv);
    }
    match last_err {
        Some(err) => CursorLookup::Corrupt(err),
        None => CursorLookup::NoneWithOtherCursors,
    }
}

fn scan_loro_source(
    data_dir: &Path,
    workspace_id: &str,
    current_user_id: &str,
    scratch: &Path,
) -> (StableSourceResult, HashMap<String, SessionMetaInfo>) {
    let source_db = data_dir
        .join("loro-repo")
        .join(workspace_id)
        .join("repo.sqlite3");
    let copied_db =
        match snapshot_sqlite_to_temp(data_dir, &source_db, scratch, "loro-repo.sqlite3") {
            SnapshotOutcome::Absent => return (StableSourceResult::absent(), HashMap::new()),
            SnapshotOutcome::Failed { code, detail } => {
                return (StableSourceResult::error(code, detail), HashMap::new());
            }
            SnapshotOutcome::Copied(path) => path,
        };

    let conn = match Connection::open_with_flags(&copied_db, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Ok(c) => c,
        Err(err) => {
            return (
                StableSourceResult::error("corrupt", err.to_string()),
                HashMap::new(),
            );
        }
    };

    let meta_map = load_meta_sessions(&conn);
    let mut result = StableSourceResult::absent();

    if !table_exists(&conn, "docs") && !table_exists(&conn, "doc_updates") {
        if let Err(err) = conn.query_row("SELECT 1 FROM sqlite_master LIMIT 1", [], |_r| Ok(())) {
            return (
                StableSourceResult::error("corrupt", err.to_string()),
                meta_map,
            );
        }
        return (result.finalize(), meta_map);
    }

    let has_any_remote_cursors = table_exists(&conn, "remote_cursors")
        && conn
            .query_row("SELECT EXISTS(SELECT 1 FROM remote_cursors)", [], |r| {
                r.get::<_, bool>(0)
            })
            .unwrap_or_default();

    let doc_ids: BTreeSet<String> = {
        let mut ids = BTreeSet::new();
        for table in ["docs", "doc_updates"] {
            if !table_exists(&conn, table) {
                continue;
            }
            let sql = format!("SELECT DISTINCT doc_id FROM {table} WHERE doc_id LIKE 'session-%'");
            let Ok(mut stmt) = conn.prepare(&sql) else {
                result.error = Some(StableSourceError {
                    code: "corrupt".to_owned(),
                    detail: format!("Could not query {table}"),
                });
                return (result.finalize(), meta_map);
            };
            let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0)) else {
                result.error = Some(StableSourceError {
                    code: "corrupt".to_owned(),
                    detail: format!("Could not read {table}"),
                });
                return (result.finalize(), meta_map);
            };
            for id in rows.flatten() {
                ids.insert(id);
            }
        }
        ids
    };

    for doc_id in doc_ids {
        let session_id = match doc_id.strip_prefix("session-") {
            Some(sid) if !sid.is_empty() => sid,
            _ => continue,
        };
        let session_meta = meta_map.get(session_id);
        let doc = LoroDoc::new();
        let mut import_err: Option<String> = None;

        if table_exists(&conn, "docs") {
            match conn.query_row(
                "SELECT snapshot FROM docs WHERE doc_id = ?1",
                [&doc_id],
                |r| r.get::<_, Vec<u8>>(0),
            ) {
                Ok(snap) => {
                    if let Err(err) = doc.import(&snap) {
                        import_err = Some(err.to_string());
                    }
                }
                Err(rusqlite::Error::QueryReturnedNoRows) => {}
                Err(err) => import_err = Some(err.to_string()),
            }
        }
        if import_err.is_none() && table_exists(&conn, "doc_updates") {
            match conn
                .prepare("SELECT update_data FROM doc_updates WHERE doc_id = ?1 ORDER BY id ASC")
            {
                Ok(mut stmt) => match stmt.query_map([&doc_id], |r| r.get::<_, Vec<u8>>(0)) {
                    Ok(rows) => {
                        for row in rows {
                            match row {
                                Ok(bytes) => {
                                    if let Err(err) = doc.import(&bytes) {
                                        import_err = Some(err.to_string());
                                        break;
                                    }
                                }
                                Err(err) => {
                                    import_err = Some(err.to_string());
                                    break;
                                }
                            }
                        }
                    }
                    Err(err) => import_err = Some(err.to_string()),
                },
                Err(err) => import_err = Some(err.to_string()),
            }
        }

        if let Some(detail) = import_err {
            result.warnings.push(StableSourceWarning {
                code: "corrupt_doc".to_owned(),
                session_id: Some(session_id.to_owned()),
                detail,
            });
            continue;
        }

        let current_vv = doc.state_vv();
        let (confirmed_ids, sync_state): (HashSet<String>, &'static str) =
            match lookup_loro_cursor(&conn, &doc_id, has_any_remote_cursors) {
                CursorLookup::Confirmed(confirmed_vv) => {
                    if vv_covers(&confirmed_vv, &current_vv) {
                        continue;
                    }
                    let frontiers = doc.vv_to_frontiers(&confirmed_vv);
                    match doc.fork_at(&frontiers) {
                        Ok(base_doc) => {
                            let ids = doc_history_entries(&base_doc)
                                .into_iter()
                                .filter_map(|e| {
                                    e.get("id").and_then(Value::as_str).map(ToOwned::to_owned)
                                })
                                .collect();
                            (ids, SYNC_STATE_UNSYNCED)
                        }
                        Err(err) => {
                            result.warnings.push(StableSourceWarning {
                                code: "corrupt_cursor".to_owned(),
                                session_id: Some(session_id.to_owned()),
                                detail: err.to_string(),
                            });
                            (HashSet::new(), SYNC_STATE_UNKNOWN)
                        }
                    }
                }
                CursorLookup::Corrupt(detail) => {
                    result.warnings.push(StableSourceWarning {
                        code: "corrupt_cursor".to_owned(),
                        session_id: Some(session_id.to_owned()),
                        detail,
                    });
                    (HashSet::new(), SYNC_STATE_UNKNOWN)
                }
                CursorLookup::NoneWithOtherCursors => (HashSet::new(), SYNC_STATE_UNSYNCED),
                CursorLookup::NoneNoCursors => {
                    result.warnings.push(StableSourceWarning {
                        code: "no_sync_cursor".to_owned(),
                        session_id: Some(session_id.to_owned()),
                        detail: "No sync cursor available to confirm upload status".to_owned(),
                    });
                    (HashSet::new(), SYNC_STATE_UNKNOWN)
                }
            };

        for entry in doc_history_entries(&doc) {
            let Some(entry_id) = entry
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if confirmed_ids.contains(entry_id) || entry_is_encrypted(&entry) {
                continue;
            }
            if !check_entry_account(
                &entry,
                session_meta,
                current_user_id,
                &mut result.skipped_other_account,
                &mut result.skipped_unverified_account,
            ) {
                continue;
            }
            let text = extract_entry_text(&entry);
            if text.trim().is_empty() {
                continue;
            }
            result.items.push(StableUnsyncedItem {
                source: SOURCE_LORO.to_owned(),
                session_id: session_id.to_owned(),
                session_title: session_meta.and_then(|m| m.title.clone()),
                entry_id: entry_id.to_owned(),
                role: entry
                    .get("role")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                timestamp_ms: parse_timestamp_ms(
                    entry.get("timestamp").or_else(|| entry.get("createdAt")),
                ),
                text,
                sync_state: sync_state.to_owned(),
            });
        }
    }

    (result.finalize(), meta_map)
}

fn parse_roost_space_session(name: &str, prefix: &str) -> Option<String> {
    let (length, rest) = name.split_once(':')?;
    let len: usize = length.parse().ok()?;
    if rest.as_bytes().get(len) != Some(&b':') {
        return None;
    }
    let session = rest.get(..len)?.strip_prefix(prefix)?;
    (!session.is_empty() && !session.contains(':')).then(|| session.to_owned())
}

fn retains_outbox(storage: &Arc<dyn Storage>) -> Result<bool, String> {
    let mut retain = StoreOptions::default().retain_outbox;
    storage
        .transact(false, &mut |tx| {
            match tx.get("roost_store_config", b"retain_outbox")? {
                Some(value) if value == [0] => retain = false,
                Some(value) if value == [1] => retain = true,
                Some(_) => {
                    return Err(loro_roost::Error::Storage(
                        "corrupt outbox retention configuration".into(),
                    ));
                }
                None => {}
            }
            Ok(())
        })
        .map_err(err_text)?;
    Ok(retain)
}

fn resolve_active_roost_stream(store: &Store, root: &str) -> Result<String, String> {
    let mut current = root.to_owned();
    let mut seen = BTreeSet::new();
    let next_prefix = format!("{root}:generation:");
    loop {
        if !seen.insert(current.clone()) {
            return Err("generation cycle".to_owned());
        }
        let stream = store.stream(&current).map_err(err_text)?;
        let next_key = IndexKey {
            table: "lody_history_generation_v1".into(),
            key: b"next".to_vec(),
        };
        let pointer = stream.read_index(&[next_key]).map_err(err_text)?.remove(0);
        let Some(pointer) = pointer else {
            return Ok(current);
        };
        let turn_id = TurnId::from_slice(&pointer).map_err(err_text)?;
        let TurnReadResult::Found(turn) = stream.read_turn(turn_id).map_err(err_text)? else {
            return Err("incomplete generation pointer".to_owned());
        };
        if turn.sealed.is_none() || !turn.body_verified || !turn.hash_verified {
            return Err("unverified generation pointer".to_owned());
        }
        let Some(next) = turn.content["next"]
            .as_str()
            .filter(|n| n.starts_with(&next_prefix))
        else {
            return Err("invalid generation pointer".to_owned());
        };
        current = next.to_owned();
    }
}

fn is_roost_turn_covered(
    storage: &Arc<dyn Storage>,
    remotes: &[RemoteRecord],
    stream_id: &str,
    turn_id: TurnId,
    next_seq: u64,
) -> Result<bool, String> {
    let mut covered = false;
    storage
        .transact(false, &mut |tx| {
            for remote in remotes {
                let scope = loro_roost::sync::coverage::CoverageScope {
                    remote: remote.id,
                    generation: remote.generation.clone(),
                    stream: stream_id.to_owned(),
                };
                if let Ok(ck) = closed_key(&scope, turn_id)
                    && tx.get(COVERAGE_SPACE, &ck)?.is_some()
                {
                    covered = true;
                    return Ok(());
                }
                if let Ok(cov_k) = coverage_key(&scope, turn_id)
                    && let Some(bytes) = tx.get(COVERAGE_SPACE, &cov_k)?
                    && bytes.len() > 1
                    && let Some(&tag) = bytes.first()
                    && matches!(tag, 1..=3)
                    && let Ok(val) = serde_json::from_slice::<Value>(&bytes[1..])
                    && let Some(prefix_len) = val.get("prefix_len").and_then(Value::as_u64)
                    && prefix_len >= next_seq
                {
                    covered = true;
                    return Ok(());
                }
            }
            Ok(())
        })
        .map_err(err_text)?;
    Ok(covered)
}

fn scan_roost_source(
    data_dir: &Path,
    workspace_id: &str,
    current_user_id: &str,
    meta_map: &HashMap<String, SessionMetaInfo>,
    scratch: &Path,
) -> StableSourceResult {
    let source_db = data_dir.join(ROOST_FILE);
    let copied_db =
        match snapshot_sqlite_to_temp(data_dir, &source_db, scratch, "roost-scan.sqlite3") {
            SnapshotOutcome::Absent => return StableSourceResult::absent(),
            SnapshotOutcome::Failed { code, detail } => {
                return StableSourceResult::error(code, detail);
            }
            SnapshotOutcome::Copied(path) => path,
        };

    let prefix = format!("{workspace_id}:sh:");
    let sessions: BTreeSet<String> = {
        let ro_conn =
            match Connection::open_with_flags(&copied_db, OpenFlags::SQLITE_OPEN_READ_ONLY) {
                Ok(c) => c,
                Err(err) => return StableSourceResult::error("corrupt", err.to_string()),
            };
        if !table_exists(&ro_conn, "roost_spaces") {
            return StableSourceResult::error("corrupt", "Missing roost_spaces table".to_owned());
        }
        match ro_conn
            .prepare("SELECT name FROM roost_spaces")
            .and_then(|mut s| {
                s.query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()
            }) {
            Ok(names) => names
                .iter()
                .filter_map(|name| parse_roost_space_session(name, &prefix))
                .collect(),
            Err(err) => return StableSourceResult::error("corrupt", err.to_string()),
        }
    };

    if sessions.is_empty() {
        return StableSourceResult::absent().finalize();
    }

    let storage: Arc<dyn Storage> = match SqliteStorage::open(&copied_db) {
        Ok(s) => Arc::new(s),
        Err(err) => return StableSourceResult::error("corrupt", err.to_string()),
    };
    let retain_outbox = match retains_outbox(&storage) {
        Ok(r) => r,
        Err(err) => return StableSourceResult::error("corrupt", err),
    };
    let options = StoreOptions {
        retain_outbox,
        ..StoreOptions::default()
    };
    let store = match Store::open_with_options(
        Arc::clone(&storage),
        Arc::new(|_: &str, _: &OwnerId| true),
        Arc::new(SystemClock),
        4,
        options,
    ) {
        Ok(s) => s,
        Err(err) => return StableSourceResult::error("corrupt", err.to_string()),
    };

    let all_remotes = RemoteRegistry::new(Arc::clone(&storage))
        .list()
        .unwrap_or_default();
    let has_any_remote = !all_remotes.is_empty();
    let mut result = StableSourceResult::absent();

    for session_id in sessions {
        let root_stream = format!("{workspace_id}:sh:{session_id}");
        let active_stream_id = match resolve_active_roost_stream(&store, &root_stream) {
            Ok(id) => id,
            Err(detail) => {
                result.warnings.push(StableSourceWarning {
                    code: "corrupt_stream".to_owned(),
                    session_id: Some(session_id),
                    detail,
                });
                continue;
            }
        };
        let stream = match store.stream(&active_stream_id) {
            Ok(s) => s,
            Err(err) => {
                result.warnings.push(StableSourceWarning {
                    code: "corrupt_stream".to_owned(),
                    session_id: Some(session_id),
                    detail: err.to_string(),
                });
                continue;
            }
        };

        let matching_remotes: Vec<RemoteRecord> = all_remotes
            .iter()
            .filter(|r| r.endpoint.stream == active_stream_id || r.endpoint.stream == root_stream)
            .cloned()
            .collect();

        let mut cursor = 0u64;
        let mut seen_turns = HashSet::new();
        let mut local_turns = Vec::new();
        let mut scan_err: Option<String> = None;
        loop {
            match stream.events_after(cursor, ROOST_EVENT_PAGE) {
                Ok(events) => {
                    if events.is_empty() {
                        break;
                    }
                    let count = events.len();
                    for record in events {
                        cursor = record.cursor;
                        if let Event::Changed {
                            update,
                            origin: Origin::Local,
                        } = record.event
                            && seen_turns.insert(update.turn_id)
                        {
                            local_turns.push(update.turn_id);
                        }
                    }
                    if count < ROOST_EVENT_PAGE {
                        break;
                    }
                }
                Err(err) => {
                    scan_err = Some(err.to_string());
                    break;
                }
            }
        }
        if let Some(detail) = scan_err {
            result.warnings.push(StableSourceWarning {
                code: "corrupt_stream".to_owned(),
                session_id: Some(session_id.clone()),
                detail,
            });
            continue;
        }

        let session_meta = meta_map.get(&session_id);
        for turn_id in local_turns {
            let turn = match stream.read_turn(turn_id) {
                Ok(TurnReadResult::Found(t)) => t,
                Ok(_) => continue,
                Err(err) => {
                    result.warnings.push(StableSourceWarning {
                        code: "corrupt_turn".to_owned(),
                        session_id: Some(session_id.clone()),
                        detail: err.to_string(),
                    });
                    continue;
                }
            };

            let sync_state = if !matching_remotes.is_empty() {
                match is_roost_turn_covered(
                    &storage,
                    &matching_remotes,
                    &active_stream_id,
                    turn_id,
                    turn.next_seq,
                ) {
                    Ok(true) => continue,
                    Ok(false) => SYNC_STATE_UNSYNCED,
                    Err(detail) => {
                        result.warnings.push(StableSourceWarning {
                            code: "corrupt_coverage".to_owned(),
                            session_id: Some(session_id.clone()),
                            detail,
                        });
                        SYNC_STATE_UNKNOWN
                    }
                }
            } else if has_any_remote {
                SYNC_STATE_UNSYNCED
            } else {
                SYNC_STATE_UNKNOWN
            };

            let Some(meta_obj) = turn.content.get("lodyHistory").and_then(Value::as_object) else {
                continue;
            };
            if meta_obj.get("kind").and_then(Value::as_str) != Some("message") {
                continue;
            }
            let Some(content) = turn.content.get("content") else {
                continue;
            };
            if entry_is_encrypted(content) {
                continue;
            }
            if !check_entry_account(
                content,
                session_meta,
                current_user_id,
                &mut result.skipped_other_account,
                &mut result.skipped_unverified_account,
            ) {
                continue;
            }
            let text = extract_entry_text(content);
            if text.trim().is_empty() {
                continue;
            }
            let entry_id = content
                .get("id")
                .or_else(|| meta_obj.get("businessId"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| hex::encode(turn_id.as_bytes()));

            result.items.push(StableUnsyncedItem {
                source: SOURCE_ROOST.to_owned(),
                session_id: session_id.clone(),
                session_title: session_meta.and_then(|m| m.title.clone()),
                entry_id,
                role: content
                    .get("role")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                timestamp_ms: parse_timestamp_ms(
                    content
                        .get("timestamp")
                        .or_else(|| content.get("createdAt")),
                ),
                text,
                sync_state: sync_state.to_owned(),
            });
        }
    }

    drop(store);
    drop(storage);
    result.finalize()
}

#[cfg(test)]
mod tests {
    use super::*;
    use flock::{Flock, FormatConfig};
    use loro::{LoroDoc, LoroValue};
    use loro_roost::storage::{SqliteStorage, Storage};
    use loro_roost::sync::coverage::{CoverageScope, CoverageStore};
    use loro_roost::sync::registry::{
        EndpointConfig, Generation, GenerationSource, RemoteRegistry,
    };
    use loro_roost::{Identity, OwnerId, Store, StoreOptions, SystemClock};
    use rusqlite::{Connection, params};
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::collections::{BTreeMap, HashMap};
    use std::fs;
    use std::sync::Arc;
    use tempfile::TempDir;

    const WS: &str = "ws_cloud_test_01";
    const ACCOUNT_A: &str = "user_alice";
    const ACCOUNT_B: &str = "user_bob";

    fn snapshot_tree_hashes(root: &Path) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let rel = path
                    .strip_prefix(root)
                    .expect("rel")
                    .to_string_lossy()
                    .into_owned();
                let meta = fs::symlink_metadata(&path).expect("metadata");
                if meta.file_type().is_symlink() {
                    let target = fs::read_link(&path).expect("read_link");
                    out.insert(rel, format!("symlink:{}", target.display()));
                } else if meta.is_dir() {
                    out.insert(rel, "dir".to_owned());
                    stack.push(path);
                } else {
                    let bytes = fs::read(&path).expect("read file");
                    let digest = hex::encode(Sha256::digest(&bytes));
                    out.insert(rel, digest);
                }
            }
        }
        out
    }

    fn init_loro_repo_db(data_dir: &Path, ws: &str) -> (std::path::PathBuf, Connection) {
        let dir = data_dir.join("loro-repo").join(ws);
        fs::create_dir_all(&dir).expect("mkdir loro-repo");
        let db_path = dir.join("repo.sqlite3");
        let conn = Connection::open(&db_path).expect("open loro db");
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE docs (
               doc_id TEXT PRIMARY KEY,
               snapshot BLOB NOT NULL,
               updated_at INTEGER NOT NULL,
               snapshot_digest TEXT
             );
             CREATE TABLE doc_updates (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               doc_id TEXT NOT NULL,
               update_data BLOB NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE meta_snapshot (
               id INTEGER PRIMARY KEY,
               snapshot BLOB NOT NULL,
               updated_at INTEGER NOT NULL,
               snapshot_digest TEXT
             );
             CREATE TABLE meta_updates (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               update_data BLOB NOT NULL,
               created_at INTEGER NOT NULL
             );
             CREATE TABLE doc_cursor_urls (
               doc_id TEXT NOT NULL,
               stream_url TEXT NOT NULL,
               PRIMARY KEY (doc_id, stream_url)
             );
             CREATE TABLE remote_cursors (
               stream_url TEXT PRIMARY KEY,
               next_offset TEXT NOT NULL,
               server_lower_bound_version TEXT NOT NULL,
               updated_at_ms INTEGER NOT NULL
             );",
        )
        .expect("init schema");
        (db_path, conn)
    }

    fn make_entry(id: &str, role: &str, user_id: Option<&str>, text: &str, ts: i64) -> LoroValue {
        let mut map = HashMap::new();
        map.insert("id".to_owned(), LoroValue::String(id.into()));
        map.insert("role".to_owned(), LoroValue::String(role.into()));
        if let Some(uid) = user_id {
            map.insert("userId".to_owned(), LoroValue::String(uid.into()));
        }
        map.insert("timestamp".to_owned(), LoroValue::I64(ts));
        let mut item = HashMap::new();
        item.insert("type".to_owned(), LoroValue::String("text".into()));
        item.insert("text".to_owned(), LoroValue::String(text.into()));
        map.insert(
            "items".to_owned(),
            LoroValue::List(vec![LoroValue::Map(item.into())].into()),
        );
        LoroValue::Map(map.into())
    }

    fn write_meta_session(conn: &Connection, sessions: &[(&str, &str, &str)]) {
        let mut flock = Flock::create(FormatConfig::v1(), "test-peer").expect("flock");
        for (sid, title, user_id) in sessions {
            let room = format!("session-{sid}");
            flock
                .put(vec![json!("e"), json!(room)], json!(true), Some(1000))
                .expect("put e");
            flock
                .put(
                    vec![json!("m"), json!(room), json!("title")],
                    json!(title),
                    Some(1000),
                )
                .expect("put title");
            flock
                .put(
                    vec![json!("m"), json!(room), json!("userId")],
                    json!(user_id),
                    Some(1000),
                )
                .expect("put userId");
        }
        let bytes = flock.export_file_bytes().expect("export flock").to_vec();
        conn.execute(
            "INSERT INTO meta_snapshot (id, snapshot, updated_at) VALUES (1, ?1, 1000)",
            params![bytes],
        )
        .expect("insert meta");
    }

    fn vv_to_json(vv: &loro::VersionVector) -> String {
        let mut map = serde_json::Map::new();
        for (peer, counter) in vv.iter() {
            map.insert(peer.to_string(), json!(counter));
        }
        Value::Object(map).to_string()
    }

    fn write_roost_fixture(
        data_dir: &Path,
        ws: &str,
        configure: impl FnOnce(&Store, &Arc<dyn Storage>),
    ) -> std::path::PathBuf {
        let db_path = data_dir.join("roost-history.sqlite3");
        let storage: Arc<dyn Storage> =
            Arc::new(SqliteStorage::open(&db_path).expect("open roost sqlite"));
        let store = Store::open_with_options(
            Arc::clone(&storage),
            Arc::new(|_: &str, _: &OwnerId| true),
            Arc::new(SystemClock),
            4,
            StoreOptions::default(),
        )
        .expect("open roost store");
        configure(&store, &storage);
        drop(store);
        drop(storage);
        let _ = ws;
        db_path
    }

    fn roost_user_envelope(id: &str, user_id: Option<&str>, text: &str, ts: i64) -> Value {
        let mut content = json!({
            "id": id,
            "role": "user",
            "timestamp": ts,
            "items": [{ "type": "text", "text": text }],
        });
        if let Some(uid) = user_id {
            content["userId"] = json!(uid);
        }
        json!({
            "lodyHistory": {
                "version": "1",
                "kind": "message",
                "businessId": id,
                "segmentId": "primary",
            },
            "content": content,
            "attachments": [],
        })
    }

    fn create_and_seal_roost_turn(
        stream: &loro_roost::StreamHandle,
        identity: Identity,
        content: Value,
    ) -> (loro_roost::TurnId, u32) {
        let writer = stream.writer(identity).expect("writer");
        let commit = writer.create(vec![], content).expect("create turn");
        let turn_id = commit.updates[0].turn_id;
        let _ = writer.seal(turn_id, 1).expect("seal turn");
        (turn_id, 2)
    }

    #[test]
    fn absent_data_dir_reports_absent_without_creating_files() {
        let tmp = TempDir::new().expect("tempdir");
        let before = snapshot_tree_hashes(tmp.path());
        let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
        let after = snapshot_tree_hashes(tmp.path());

        assert_eq!(before, after);
        assert_eq!(report.sources.loro.status, StableSourceStatus::Absent);
        assert_eq!(report.sources.roost.status, StableSourceStatus::Absent);
        assert!(report.sources.loro.items.is_empty());
        assert!(report.sources.roost.items.is_empty());
    }

    #[test]
    fn loro_synced_unsynced_unknown_and_account_filtering() {
        let tmp = TempDir::new().expect("tempdir");
        let (_, conn) = init_loro_repo_db(tmp.path(), WS);
        write_meta_session(
            &conn,
            &[
                ("sess_synced", "Synced Chat", ACCOUNT_A),
                ("sess_offline", "Offline Chat", ACCOUNT_A),
                ("sess_other", "Bob Chat", ACCOUNT_B),
                ("sess_nocursor", "Unknown Chat", ACCOUNT_A),
            ],
        );

        {
            let doc = LoroDoc::new();
            doc.set_peer_id(101).expect("peer");
            doc.get_list("history")
                .push(make_entry(
                    "u_s1",
                    "user",
                    Some(ACCOUNT_A),
                    "already synced",
                    1_700_000_001_000,
                ))
                .expect("push");
            let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
            let url = format!("https://streams.test/ds/b/{WS}:s:sess_synced");
            conn.execute(
                "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
                params!["session-sess_synced", snap],
            )
            .expect("doc");
            conn.execute(
                "INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?1, ?2)",
                params!["session-sess_synced", url],
            )
            .expect("cursor url");
            conn.execute(
                "INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?1, '10', ?2, 2000)",
                params![url, vv_to_json(&doc.state_vv())],
            )
            .expect("remote cursor");
        }

        {
            let doc = LoroDoc::new();
            doc.set_peer_id(102).expect("peer");
            doc.get_list("history")
                .push(make_entry(
                    "u_o1",
                    "user",
                    Some(ACCOUNT_A),
                    "synced prefix",
                    1_700_000_002_000,
                ))
                .expect("push1");
            let confirmed_vv = doc.state_vv();
            let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
            doc.get_list("history")
                .push(make_entry(
                    "u_o2",
                    "user",
                    Some(ACCOUNT_A),
                    "offline unsynced draft",
                    1_700_000_003_000,
                ))
                .expect("push2");
            doc.get_list("history")
                .push(make_entry(
                    "u_o3",
                    "user",
                    Some(ACCOUNT_B),
                    "bobs secret message",
                    1_700_000_004_000,
                ))
                .expect("push3");
            let upd = doc
                .export(loro::ExportMode::updates(&confirmed_vv))
                .expect("upd");
            let url = format!("https://streams.test/ds/b/{WS}:s:sess_offline");
            conn.execute(
                "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
                params!["session-sess_offline", snap],
            )
            .expect("doc");
            conn.execute(
                "INSERT INTO doc_updates (doc_id, update_data, created_at) VALUES (?1, ?2, 2000)",
                params!["session-sess_offline", upd],
            )
            .expect("upd");
            conn.execute(
                "INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?1, ?2)",
                params!["session-sess_offline", url],
            )
            .expect("cursor url");
            conn.execute(
                "INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?1, '5', ?2, 2000)",
                params![url, vv_to_json(&confirmed_vv)],
            )
            .expect("remote cursor");
        }

        {
            let doc = LoroDoc::new();
            doc.set_peer_id(103).expect("peer");
            doc.get_list("history")
                .push(make_entry(
                    "u_b1",
                    "user",
                    Some(ACCOUNT_B),
                    "bob private chat",
                    1_700_000_005_000,
                ))
                .expect("push");
            let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
            conn.execute(
                "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
                params!["session-sess_other", snap],
            )
            .expect("doc");
        }

        {
            let doc = LoroDoc::new();
            doc.set_peer_id(104).expect("peer");
            doc.get_list("history")
                .push(make_entry(
                    "u_c1",
                    "user",
                    Some(ACCOUNT_A),
                    "cursor broken text",
                    1_700_000_006_000,
                ))
                .expect("push");
            let snap = doc.export(loro::ExportMode::Snapshot).expect("snap");
            let url = format!("https://streams.test/ds/b/{WS}:s:sess_nocursor");
            conn.execute(
                "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
                params!["session-sess_nocursor", snap],
            )
            .expect("doc");
            conn.execute(
                "INSERT INTO doc_cursor_urls (doc_id, stream_url) VALUES (?1, ?2)",
                params!["session-sess_nocursor", url],
            )
            .expect("cursor url");
            conn.execute(
                "INSERT INTO remote_cursors (stream_url, next_offset, server_lower_bound_version, updated_at_ms) VALUES (?1, '1', '{bad json', 2000)",
                params![url],
            )
            .expect("bad cursor");
        }

        conn.execute(
            "INSERT INTO docs (doc_id, snapshot, updated_at) VALUES ('session-sess_corrupt', X'DEADBEEF', 1000)",
            [],
        )
        .expect("corrupt doc");

        let before = snapshot_tree_hashes(tmp.path());
        let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
        let after = snapshot_tree_hashes(tmp.path());

        assert_eq!(
            before, after,
            "scan must never modify or create files in data_dir"
        );
        assert_eq!(report.sources.loro.status, StableSourceStatus::Found);
        assert_eq!(report.sources.loro.skipped_other_account, 2);

        let offline = report
            .sources
            .loro
            .items
            .iter()
            .find(|i| i.entry_id == "u_o2")
            .expect("offline item found");
        assert_eq!(offline.session_id, "sess_offline");
        assert_eq!(offline.session_title.as_deref(), Some("Offline Chat"));
        assert_eq!(offline.text, "offline unsynced draft");
        assert_eq!(offline.timestamp_ms, Some(1_700_000_003_000));
        assert_eq!(offline.sync_state, SYNC_STATE_UNSYNCED);

        let unknown = report
            .sources
            .loro
            .items
            .iter()
            .find(|i| i.entry_id == "u_c1")
            .expect("corrupt-cursor item reported as unknown");
        assert_eq!(unknown.sync_state, SYNC_STATE_UNKNOWN);

        assert!(
            !report
                .sources
                .loro
                .items
                .iter()
                .any(|i| i.entry_id == "u_s1" || i.entry_id == "u_o1"),
            "already synced entries must never be reported"
        );
        assert!(
            !report
                .sources
                .loro
                .items
                .iter()
                .any(|i| i.entry_id == "u_o3" || i.entry_id == "u_b1"),
            "other account entries must never leak"
        );
        assert!(
            report
                .sources
                .loro
                .warnings
                .iter()
                .any(|w| w.code == "corrupt_doc" && w.session_id.as_deref() == Some("sess_corrupt"))
        );
        drop(conn);
    }

    #[test]
    fn roost_synced_unsynced_other_account_and_hash_invariance() {
        let tmp = TempDir::new().expect("tempdir");
        let identity = Identity::generate();
        let generation = Generation {
            bytes: vec![0, 1],
            source: GenerationSource::AppMarker,
        };
        let stream_id = format!("{WS}:sh:rs_main");
        write_roost_fixture(tmp.path(), WS, |store, storage| {
            let registry = RemoteRegistry::new(Arc::clone(storage));
            let remote_id = registry
                .register(
                    "default",
                    EndpointConfig {
                        url: "https://streams.test".to_owned(),
                        stream: stream_id.clone(),
                    },
                    generation.clone(),
                )
                .expect("register remote");
            let scope = CoverageScope {
                remote: remote_id,
                generation,
                stream: stream_id.clone(),
            };
            let stream = store.stream(&stream_id).expect("stream");
            let (synced_turn, synced_next_seq) = create_and_seal_roost_turn(
                &stream,
                identity.clone(),
                roost_user_envelope(
                    "r_synced",
                    Some(ACCOUNT_A),
                    "roost already uploaded",
                    1_700_000_010_000,
                ),
            );
            let coverage = CoverageStore::new(Arc::clone(storage));
            for seq in 0..synced_next_seq {
                let is_seal = seq + 1 == synced_next_seq;
                coverage
                    .mark_present(&scope, synced_turn, seq, [seq as u8; 32], is_seal, &[])
                    .expect("mark synced");
            }
            let _ = create_and_seal_roost_turn(
                &stream,
                identity.clone(),
                roost_user_envelope(
                    "r_unsynced",
                    Some(ACCOUNT_A),
                    "roost offline message",
                    1_700_000_011_000,
                ),
            );
            let _ = create_and_seal_roost_turn(
                &stream,
                identity,
                roost_user_envelope(
                    "r_bob",
                    Some(ACCOUNT_B),
                    "roost bob private",
                    1_700_000_012_000,
                ),
            );
        });

        let before = snapshot_tree_hashes(tmp.path());
        let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
        let after = snapshot_tree_hashes(tmp.path());

        assert_eq!(before, after, "roost scan must never mutate data_dir");
        assert_eq!(report.sources.roost.status, StableSourceStatus::Found);
        assert_eq!(report.sources.roost.skipped_other_account, 1);
        assert_eq!(report.sources.roost.items.len(), 1);
        let item = &report.sources.roost.items[0];
        assert_eq!(item.session_id, "rs_main");
        assert_eq!(item.entry_id, "r_unsynced");
        assert_eq!(item.text, "roost offline message");
        assert_eq!(item.timestamp_ms, Some(1_700_000_011_000));
        assert_eq!(item.sync_state, SYNC_STATE_UNSYNCED);
    }

    #[test]
    fn encrypted_workspace_is_skipped_and_corrupt_source_is_isolated() {
        {
            let tmp = TempDir::new().expect("tempdir");
            let (_, _conn) = init_loro_repo_db(tmp.path(), WS);
            fs::write(
                tmp.path().join("workspace_mode_pins.json"),
                serde_json::to_vec(&json!({
                    "version": 1,
                    "pins": { WS: { "mode": "e2ee" } }
                }))
                .expect("json"),
            )
            .expect("write pins");
            let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
            assert_eq!(
                report.sources.loro.status,
                StableSourceStatus::SkippedEncrypted
            );
            assert_eq!(
                report.sources.roost.status,
                StableSourceStatus::SkippedEncrypted
            );
        }

        {
            let tmp = TempDir::new().expect("tempdir");
            let loro_dir = tmp.path().join("loro-repo").join(WS);
            fs::create_dir_all(&loro_dir).expect("mkdir");
            fs::write(loro_dir.join("repo.sqlite3"), b"not a sqlite database").expect("garbage");

            let identity = Identity::generate();
            let stream_id = format!("{WS}:sh:rs_ok");
            write_roost_fixture(tmp.path(), WS, |store, _storage| {
                let stream = store.stream(&stream_id).expect("stream");
                let _ = create_and_seal_roost_turn(
                    &stream,
                    identity,
                    roost_user_envelope(
                        "r_ok",
                        Some(ACCOUNT_A),
                        "survived corrupt loro",
                        1_700_000_020_000,
                    ),
                );
            });

            let before = snapshot_tree_hashes(tmp.path());
            let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
            let after = snapshot_tree_hashes(tmp.path());

            assert_eq!(before, after);
            assert_eq!(report.sources.loro.status, StableSourceStatus::Error);
            assert_eq!(report.sources.roost.status, StableSourceStatus::Found);
            assert_eq!(report.sources.roost.items[0].entry_id, "r_ok");
            assert_eq!(report.sources.roost.items[0].sync_state, SYNC_STATE_UNKNOWN);
        }

        #[cfg(unix)]
        {
            let tmp = TempDir::new().expect("tempdir");
            let outside = TempDir::new().expect("outside");
            let (_, _outside_conn) = init_loro_repo_db(outside.path(), WS);
            let loro_dir = tmp.path().join("loro-repo").join(WS);
            fs::create_dir_all(&loro_dir).expect("mkdir");
            std::os::unix::fs::symlink(
                outside
                    .path()
                    .join("loro-repo")
                    .join(WS)
                    .join("repo.sqlite3"),
                loro_dir.join("repo.sqlite3"),
            )
            .expect("symlink");
            let report = scan_stable_unsynced(tmp.path(), WS, ACCOUNT_A);
            assert_eq!(report.sources.loro.status, StableSourceStatus::Error);
            assert_eq!(
                report.sources.loro.error.as_ref().map(|e| e.code.as_str()),
                Some("symlink_rejected")
            );
        }
    }
}
