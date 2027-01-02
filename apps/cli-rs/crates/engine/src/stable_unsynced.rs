//! Read-only recovery scan for unsynced content left by stable Lody in the
//! shared data directory (`loro-repo/<ws>/repo.sqlite3` and
//! `roost-history.sqlite3`).
//!
//! Invariants:
//! - Never writes, migrates, creates, or takes locks on any file in `data_dir`.
//!   - When a SQLite source has no non-empty `-wal` sidecar, opens it directly
//!     via `file://...?mode=ro&immutable=1` (zero copies, zero locks, zero
//!     `-shm`/`-wal` sidecars in `data_dir`) with before/after source stamps.
//!   - When a SQLite source has a non-empty `-wal` sidecar, reads it directly
//!     via the pure-Rust read-only [`wal_reader::WalOverlayDb`] (zero full-DB
//!     copies, zero temp disk, zero locks, zero `-shm`/`-wal` sidecars, reads
//!     committed WAL frames faithfully) with before/after source stamps.
//! - Uses cheap metadata pre-filtering and Next-owned source/per-doc fingerprint
//!   caching (`ScanOptions::cache_dir`, never written into `loro-repo/` or
//!   `roost-history.sqlite3`) so unchanged restarts do zero DB reads and changed
//!   DBs avoid decoding already-synced documents.
//! - Supports cooperative cancellation and provably-owned temp-dir cleanup
//!   (`lody-stable-unsynced-scan-` prefix + verified `.owner.json` PID marker).
//! - Never decrypts or reads encrypted workspaces; any encryption marker or
//!   corrupt `workspace_mode_pins.json` fails closed.
//! - Never leaks items belonging to another account or with unverifiable
//!   ownership.
//! - Isolates corruption per source and per session document/stream.

mod wal_reader;

use crate::session_read::{loro_value_to_json, visit_session_meta_snapshot};
use chrono::DateTime;
use flock::{Flock, FormatConfig};
use loro::{LoroDoc, PeerID, VersionVector};
use loro_roost::storage::{Row as RoostRow, Storage, Transaction as RoostTransaction};
use loro_roost::sync::coverage::{COVERAGE_SPACE, closed_key, coverage_key};
use loro_roost::sync::registry::{RemoteRecord, RemoteRegistry};
use loro_roost::{
    Event, IndexKey, Origin, OwnerId, Store, StoreOptions, SystemClock, TurnHeaderResult, TurnId,
    TurnReadResult,
};
use parking_lot::Mutex;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::UNIX_EPOCH;
use url::Url;
use wal_reader::{RoostPage, SqlValue, WalOverlayDb, roost_decode_value, roost_page_cache_limit};

pub const SOURCE_LORO: &str = "loro";
pub const SOURCE_ROOST: &str = "roost";
pub const SYNC_STATE_UNSYNCED: &str = "unsynced";
pub const SYNC_STATE_UNKNOWN: &str = "unknown";

pub const TEMP_DIR_PREFIX: &str = "lody-stable-unsynced-scan-";
const TEMP_OWNER_MARKER: &str = ".owner.json";
const TEMP_OWNER_MAGIC: &str = "lody-stable-unsynced-scan-v1";
const SCAN_CACHE_VERSION: u32 = 1;

const ROOST_FILE: &str = "roost-history.sqlite3";
const ROOST_EVENT_PAGE: usize = 256;
const MAX_SNAPSHOT_RETRIES: usize = 2;
const SQLITE_READ_CACHE_KIB: i64 = 8192;
const MAX_OWNER_MARKER_BYTES: u64 = 4096;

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

    fn cancelled() -> Self {
        Self::error("cancelled", "Scan cancelled".to_owned())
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

impl StableUnsyncedReport {
    pub fn cancelled(workspace_id: String, account_id: String) -> Self {
        Self {
            workspace_id,
            account_id,
            sources: StableUnsyncedSources {
                loro: StableSourceResult::cancelled(),
                roost: StableSourceResult::cancelled(),
            },
        }
    }
}

/// Optional runtime controls for [`scan_stable_unsynced_with_options`].
#[derive(Clone, Debug, Default)]
pub struct ScanOptions {
    /// Next-owned directory for scan fingerprint cache files.
    /// Must NOT point into `loro-repo/` or overlap stable files.
    pub cache_dir: Option<PathBuf>,
    /// Optional temp root swept for provably stale directories left by killed scans.
    pub temp_root: Option<PathBuf>,
    /// Cooperative cancellation flag polled between docs, streams, pages, and retries.
    pub cancel: Option<Arc<AtomicBool>>,
}

/// Diagnostic counters collected during a scan (used for tests and measurements).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ScanStats {
    pub loro_cache_hit: bool,
    pub roost_cache_hit: bool,
    pub loro_docs_total: usize,
    pub loro_docs_cached: usize,
    pub loro_docs_meta_checked: usize,
    pub loro_docs_decoded: usize,
    pub loro_used_wal_overlay: bool,
    pub roost_turns_seen: usize,
    pub roost_turns_skipped_covered: usize,
    pub roost_turns_decoded: usize,
    pub roost_used_wal_overlay: bool,
    pub wal_overlay_bytes_read: u64,
    pub cancelled: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct TempOwnerMarker {
    magic: String,
    pid: u32,
    nonce: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct FileStamp {
    len: u64,
    modified_ns: u128,
    #[serde(default)]
    dev: u64,
    #[serde(default)]
    ino: u64,
    #[serde(default)]
    header_counters: Option<[u8; 12]>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct SourceStamp {
    db: FileStamp,
    wal: Option<FileStamp>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct DocFingerprint {
    updated_at: Option<i64>,
    snapshot_digest: Option<String>,
    snapshot_len: u64,
    update_count: u64,
    max_update_id: Option<i64>,
    cursor_key: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedDocOutcome {
    fingerprint: DocFingerprint,
    items: Vec<StableUnsyncedItem>,
    warnings: Vec<StableSourceWarning>,
    skipped_other_account: usize,
    skipped_unverified_account: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedSourceEntry {
    stamp: SourceStamp,
    result: StableSourceResult,
    #[serde(default)]
    loro_docs: BTreeMap<String, CachedDocOutcome>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ScanCacheFile {
    version: u32,
    workspace_id: String,
    account_id: String,
    loro: Option<CachedSourceEntry>,
    roost: Option<CachedSourceEntry>,
}

#[derive(Default)]
struct SessionMetaInfo {
    title: Option<String>,
    owner_user_id: Option<String>,
}

enum EncryptionCheck {
    Plaintext,
    Encrypted,
    PinCorrupt(String),
}

enum SourceOpenOutcome<T> {
    Absent,
    Ready(T),
    Failed { code: &'static str, detail: String },
}

#[derive(Clone, Debug, Default)]
struct DocRowMeta {
    has_snapshot: bool,
    updated_at: Option<i64>,
    snapshot_digest: Option<String>,
    snapshot_len: u64,
    update_count: u64,
    max_update_id: Option<i64>,
}

#[derive(Clone)]
enum CursorLookup {
    Confirmed { vv: VersionVector, key: String },
    Corrupt(String),
    NoneWithOtherCursors,
    NoneNoCursors,
}

impl CursorLookup {
    fn cache_key(&self) -> String {
        match self {
            Self::Confirmed { key, .. } => format!("ok:{key}"),
            Self::Corrupt(detail) => format!("corrupt:{detail}"),
            Self::NoneWithOtherCursors => "none_other".to_owned(),
            Self::NoneNoCursors => "none".to_owned(),
        }
    }
}

fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|c| c.load(Ordering::Relaxed))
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

/// Checks whether a process ID is currently alive.
/// On non-Unix platforms, conservatively returns `true` so cleanup never removes
/// directories whose owner liveness cannot be proved.
fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let Some(raw) = i32::try_from(pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
        else {
            return false;
        };
        match rustix::process::test_kill_process(raw) {
            Ok(()) => true,
            Err(err) => err == rustix::io::Errno::PERM,
        }
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Removes ONLY provably stale directories created by this feature (prefix
/// [`TEMP_DIR_PREFIX`] and a verified `.owner.json` marker whose PID is dead).
/// Never follows symlinks and never deletes current-process or unverified directories.
pub fn cleanup_stale_scan_temp_dirs(temp_root: &Path) -> usize {
    let Ok(entries) = fs::read_dir(temp_root) else {
        return 0;
    };
    let my_pid = std::process::id();
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        if !name.starts_with(TEMP_DIR_PREFIX) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            continue;
        }
        let marker_path = path.join(TEMP_OWNER_MARKER);
        let Ok(marker_meta) = fs::symlink_metadata(&marker_path) else {
            continue;
        };
        if marker_meta.file_type().is_symlink()
            || !marker_meta.file_type().is_file()
            || marker_meta.len() > MAX_OWNER_MARKER_BYTES
        {
            continue;
        }
        let Ok(bytes) = fs::read(&marker_path) else {
            continue;
        };
        let Ok(marker) = serde_json::from_slice::<TempOwnerMarker>(&bytes) else {
            continue;
        };
        if marker.magic != TEMP_OWNER_MAGIC || marker.pid == 0 || marker.nonce.trim().is_empty() {
            continue;
        }
        if marker.pid == my_pid || is_process_alive(marker.pid) {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Scans `data_dir` strictly read-only for unsynced plaintext content belonging
/// to `(workspace_id, current_user_id)` across `loro-repo/<ws>/repo.sqlite3` and
/// `roost-history.sqlite3`.
pub fn scan_stable_unsynced(
    data_dir: &Path,
    workspace_id: &str,
    current_user_id: &str,
) -> StableUnsyncedReport {
    scan_stable_unsynced_with_options(
        data_dir,
        workspace_id,
        current_user_id,
        ScanOptions::default(),
    )
}

/// Like [`scan_stable_unsynced`], with optional fingerprint cache, stale temp
/// cleanup root, and cooperative cancellation.
pub fn scan_stable_unsynced_with_options(
    data_dir: &Path,
    workspace_id: &str,
    current_user_id: &str,
    options: ScanOptions,
) -> StableUnsyncedReport {
    scan_stable_unsynced_with_stats(data_dir, workspace_id, current_user_id, options).0
}

/// Like [`scan_stable_unsynced_with_options`], also returning [`ScanStats`].
pub fn scan_stable_unsynced_with_stats(
    data_dir: &Path,
    workspace_id: &str,
    current_user_id: &str,
    options: ScanOptions,
) -> (StableUnsyncedReport, ScanStats) {
    let mut stats = ScanStats::default();
    let cancel = options.cancel.as_deref();
    let make_report = |loro, roost| StableUnsyncedReport {
        workspace_id: workspace_id.to_owned(),
        account_id: current_user_id.to_owned(),
        sources: StableUnsyncedSources { loro, roost },
    };

    if let Some(ref temp_root) = options.temp_root {
        let removed = cleanup_stale_scan_temp_dirs(temp_root);
        if removed > 0 {
            lody_telemetry::tracing::debug!(
                removed,
                "cleaned stale stable-unsynced scan temp directories"
            );
        }
    }

    if is_cancelled(cancel) {
        stats.cancelled = true;
        return (
            make_report(
                StableSourceResult::cancelled(),
                StableSourceResult::cancelled(),
            ),
            stats,
        );
    }

    if !is_valid_recovery_workspace_id(workspace_id) || current_user_id.trim().is_empty() {
        return (
            make_report(
                StableSourceResult::error(
                    "invalid_scope",
                    "Invalid workspace or account".to_owned(),
                ),
                StableSourceResult::error(
                    "invalid_scope",
                    "Invalid workspace or account".to_owned(),
                ),
            ),
            stats,
        );
    }

    match check_workspace_encryption(data_dir, workspace_id) {
        EncryptionCheck::Encrypted => {
            return (
                make_report(
                    StableSourceResult::skipped_encrypted(),
                    StableSourceResult::skipped_encrypted(),
                ),
                stats,
            );
        }
        EncryptionCheck::PinCorrupt(detail) => {
            return (
                make_report(
                    StableSourceResult::error("encryption_pin_corrupt", detail.clone()),
                    StableSourceResult::error("encryption_pin_corrupt", detail),
                ),
                stats,
            );
        }
        EncryptionCheck::Plaintext => {}
    }

    let cache_path = options
        .cache_dir
        .as_deref()
        .map(|dir| scan_cache_path(dir, workspace_id, current_user_id));
    let existing_cache = cache_path
        .as_deref()
        .and_then(|p| load_scan_cache(p, workspace_id, current_user_id));

    let (loro, meta_map, next_loro_cache) = scan_loro_source(
        data_dir,
        workspace_id,
        current_user_id,
        existing_cache.as_ref().and_then(|c| c.loro.as_ref()),
        cancel,
        &mut stats,
    );

    if is_cancelled(cancel) {
        stats.cancelled = true;
        return (make_report(loro, StableSourceResult::cancelled()), stats);
    }

    let (roost, next_roost_cache) = scan_roost_source(
        data_dir,
        workspace_id,
        current_user_id,
        &meta_map,
        existing_cache.as_ref().and_then(|c| c.roost.as_ref()),
        options.cancel.clone(),
        &mut stats,
    );

    if !stats.cancelled
        && !is_cancelled(cancel)
        && let Some(ref path) = cache_path
    {
        let should_persist = |r: &StableSourceResult| {
            r.error
                .as_ref()
                .is_none_or(|e| e.code != "cancelled" && e.code != "in_use")
        };
        if should_persist(&loro) && should_persist(&roost) {
            let cache_data = ScanCacheFile {
                version: SCAN_CACHE_VERSION,
                workspace_id: workspace_id.to_owned(),
                account_id: current_user_id.to_owned(),
                loro: next_loro_cache,
                roost: next_roost_cache,
            };
            save_scan_cache(path, &cache_data);
        }
    }

    (make_report(loro, roost), stats)
}

fn scan_cache_path(cache_dir: &Path, workspace_id: &str, account_id: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(workspace_id.as_bytes());
    hasher.update([0u8]);
    hasher.update(account_id.as_bytes());
    let key = hex::encode(hasher.finalize());
    cache_dir.join(format!("{key}.json"))
}

fn load_scan_cache(path: &Path, workspace_id: &str, account_id: &str) -> Option<ScanCacheFile> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.file_type().is_file() {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    let cache: ScanCacheFile = serde_json::from_slice(&bytes).ok()?;
    if cache.version != SCAN_CACHE_VERSION
        || cache.workspace_id != workspace_id
        || cache.account_id != account_id
    {
        return None;
    }
    Some(cache)
}

fn save_scan_cache(path: &Path, cache: &ScanCacheFile) {
    let Some(parent) = path.parent() else {
        return;
    };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    if let Ok(meta) = fs::symlink_metadata(path)
        && (meta.file_type().is_symlink() || !meta.file_type().is_file())
    {
        return;
    }
    let Ok(bytes) = serde_json::to_vec(cache) else {
        return;
    };
    static CACHE_NONCE: AtomicU64 = AtomicU64::new(0);
    let nonce = CACHE_NONCE.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(".cache-{}-{nonce}.tmp", std::process::id()));
    if fs::write(&tmp, &bytes).is_ok() {
        if let Err(err) = fs::rename(&tmp, path) {
            lody_telemetry::tracing::debug!(error = %err, "scan cache rename failed");
            if let Err(rm_err) = fs::remove_file(&tmp) {
                lody_telemetry::tracing::debug!(error = %rm_err, "scan cache temp cleanup failed");
            }
        }
    } else if let Err(rm_err) = fs::remove_file(&tmp)
        && rm_err.kind() != io::ErrorKind::NotFound
    {
        lody_telemetry::tracing::debug!(error = %rm_err, "scan cache temp cleanup failed");
    }
}

fn read_db_header_counters(path: &Path) -> Option<[u8; 12]> {
    let mut f = File::open(path).ok()?;
    let mut buf = [0u8; 100];
    f.seek(SeekFrom::Start(0)).ok()?;
    f.read_exact(&mut buf).ok()?;
    let mut out = [0u8; 12];
    // SQLite file_change_counter (24..28), schema_cookie (40..44), version_valid_for (92..96).
    out[0..4].copy_from_slice(&buf[24..28]);
    out[4..8].copy_from_slice(&buf[40..44]);
    out[8..12].copy_from_slice(&buf[92..96]);
    Some(out)
}

fn read_file_stamp(path: &Path, read_sqlite_header: bool) -> Option<FileStamp> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(not(unix))]
    let (dev, ino) = (0, 0);
    let header_counters = if read_sqlite_header && meta.len() >= 100 {
        read_db_header_counters(path)
    } else {
        None
    };
    Some(FileStamp {
        len: meta.len(),
        modified_ns,
        dev,
        ino,
        header_counters,
    })
}

fn wal_path_for(source_db: &Path) -> PathBuf {
    let mut wal_os = source_db.as_os_str().to_owned();
    wal_os.push("-wal");
    PathBuf::from(wal_os)
}

fn read_source_stamp(source_db: &Path) -> Option<SourceStamp> {
    let db = read_file_stamp(source_db, true)?;
    let wal = read_file_stamp(&wal_path_for(source_db), false);
    Some(SourceStamp { db, wal })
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

fn validate_source_paths(data_dir: &Path, source_db: &Path) -> SourceOpenOutcome<PathBuf> {
    if check_ancestor_symlink(source_db, data_dir) {
        return SourceOpenOutcome::Failed {
            code: "symlink_rejected",
            detail: "Refusing to follow symlinked directory".to_owned(),
        };
    }
    match fs::symlink_metadata(source_db) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return SourceOpenOutcome::Absent,
        Err(err) => {
            return SourceOpenOutcome::Failed {
                code: "unreadable",
                detail: err.to_string(),
            };
        }
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_file() {
                return SourceOpenOutcome::Failed {
                    code: "symlink_rejected",
                    detail: "Source database is not a regular file".to_owned(),
                };
            }
        }
    }
    let wal_path = wal_path_for(source_db);
    if is_symlink_error(&wal_path) {
        return SourceOpenOutcome::Failed {
            code: "symlink_rejected",
            detail: "Source WAL file is a symlink or non-regular file".to_owned(),
        };
    }
    SourceOpenOutcome::Ready(wal_path)
}

fn open_immutable_sqlite(source_db: &Path) -> Result<Connection, String> {
    let abs = if source_db.is_absolute() {
        source_db.to_path_buf()
    } else {
        std::env::current_dir().map_err(err_text)?.join(source_db)
    };
    let mut url = Url::from_file_path(&abs)
        .map_err(|_| "Could not encode SQLite path as file URI".to_owned())?;
    url.set_query(Some("mode=ro&immutable=1"));
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_URI
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(url.as_str(), flags).map_err(err_text)?;
    if let Err(err) = conn.execute_batch(&format!(
        "PRAGMA cache_size = -{SQLITE_READ_CACHE_KIB}; PRAGMA mmap_size = 0;"
    )) {
        lody_telemetry::tracing::debug!(error = %err, "sqlite read-only pragma update failed");
    }
    Ok(conn)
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
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [name],
        |_row| Ok(()),
    )
    .is_ok()
}

fn table_has_column(conn: &Connection, table: &str, col: &str) -> bool {
    let sql = format!("PRAGMA table_info({table})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(1)) else {
        return false;
    };
    rows.flatten().any(|name| name == col)
}

fn build_meta_map_from_blobs(blobs: Vec<Vec<u8>>) -> HashMap<String, SessionMetaInfo> {
    let mut map = HashMap::new();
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

fn load_meta_sessions_sqlite(conn: &Connection) -> HashMap<String, SessionMetaInfo> {
    let has_snap = table_exists(conn, "meta_snapshot");
    let has_upd = table_exists(conn, "meta_updates");
    if !has_snap && !has_upd {
        return HashMap::new();
    }
    let mut blobs = Vec::new();
    if has_snap
        && let Ok(mut stmt) = conn.prepare("SELECT snapshot FROM meta_snapshot ORDER BY id ASC")
        && let Ok(rows) = stmt.query_map([], |row| row.get::<_, Vec<u8>>(0))
    {
        blobs.extend(rows.flatten());
    }
    if has_upd
        && let Ok(mut stmt) = conn.prepare("SELECT update_data FROM meta_updates ORDER BY id ASC")
        && let Ok(rows) = stmt.query_map([], |row| row.get::<_, Vec<u8>>(0))
    {
        blobs.extend(rows.flatten());
    }
    build_meta_map_from_blobs(blobs)
}

fn load_meta_sessions_wal(
    db: &mut WalOverlayDb,
    cancel: Option<&AtomicBool>,
) -> HashMap<String, SessionMetaInfo> {
    let mut parts: Vec<(u8, i64, Vec<u8>)> = Vec::new();
    if let Some(schema) = db.table("meta_snapshot").cloned() {
        let id_col = schema.columns.iter().position(|c| c == "id");
        let snap_col = schema.columns.iter().position(|c| c == "snapshot");
        if let Some(sc) = snap_col
            && let Err(err) = db.scan_table("meta_snapshot", cancel, |rowid, cols| {
                let id = id_col
                    .and_then(|i| cols.get(i).and_then(SqlValue::as_i64))
                    .unwrap_or(rowid);
                if let Some(blob) = cols.into_iter().nth(sc).and_then(SqlValue::into_blob) {
                    parts.push((0, id, blob));
                }
                Ok(true)
            })
        {
            lody_telemetry::tracing::debug!(error = %err, "wal meta_snapshot read failed");
        }
    }
    if let Some(schema) = db.table("meta_updates").cloned() {
        let id_col = schema.columns.iter().position(|c| c == "id");
        let upd_col = schema.columns.iter().position(|c| c == "update_data");
        if let Some(uc) = upd_col
            && let Err(err) = db.scan_table("meta_updates", cancel, |rowid, cols| {
                let id = id_col
                    .and_then(|i| cols.get(i).and_then(SqlValue::as_i64))
                    .unwrap_or(rowid);
                if let Some(blob) = cols.into_iter().nth(uc).and_then(SqlValue::into_blob) {
                    parts.push((1, id, blob));
                }
                Ok(true)
            })
        {
            lody_telemetry::tracing::debug!(error = %err, "wal meta_updates read failed");
        }
    }
    parts.sort_by_key(|(part, id, _)| (*part, *id));
    let blobs = parts.into_iter().map(|(_, _, b)| b).collect();
    build_meta_map_from_blobs(blobs)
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

fn build_cursor_map(
    doc_urls: Vec<(String, String)>,
    remote_cursors: HashMap<String, (String, i64)>,
) -> (HashMap<String, CursorLookup>, bool) {
    let has_any = !remote_cursors.is_empty();
    let mut urls_by_doc: HashMap<String, Vec<String>> = HashMap::new();
    for (doc_id, url) in doc_urls {
        urls_by_doc.entry(doc_id).or_default().push(url);
    }
    let mut out = HashMap::with_capacity(urls_by_doc.len());
    for (doc_id, urls) in urls_by_doc {
        let mut best: Option<(i64, VersionVector, String)> = None;
        let mut last_err: Option<String> = None;
        for url in urls {
            match remote_cursors.get(&url) {
                Some((vv_json, updated_at)) => match parse_version_vector(vv_json) {
                    Ok(vv) => {
                        if best.as_ref().is_none_or(|(ts, _, _)| *updated_at > *ts) {
                            best = Some((*updated_at, vv, vv_json.clone()));
                        }
                    }
                    Err(err) => last_err = Some(err),
                },
                None => {
                    last_err = Some("cursor url missing remote_cursors row".to_owned());
                }
            }
        }
        let lookup = if let Some((_, vv, key)) = best {
            CursorLookup::Confirmed { vv, key }
        } else if let Some(err) = last_err {
            CursorLookup::Corrupt(err)
        } else if has_any {
            CursorLookup::NoneWithOtherCursors
        } else {
            CursorLookup::NoneNoCursors
        };
        out.insert(doc_id, lookup);
    }
    (out, has_any)
}

fn resolve_cursor_for_doc(
    cursor_map: &HashMap<String, CursorLookup>,
    doc_id: &str,
    has_any_remote_cursors: bool,
) -> CursorLookup {
    if let Some(lookup) = cursor_map.get(doc_id) {
        return lookup.clone();
    }
    if has_any_remote_cursors {
        CursorLookup::NoneWithOtherCursors
    } else {
        CursorLookup::NoneNoCursors
    }
}

/// Exact metadata-only version-vector pre-check using `LoroDoc::decode_import_blob_meta`.
/// Returns `Ok(true)` ONLY when every blob's metadata decoded cleanly AND
/// `confirmed_vv` covers every blob's `partial_end_vv`.
fn blobs_covered_by_cursor_meta(
    confirmed_vv: &VersionVector,
    snapshot: Option<&[u8]>,
    updates: &[Vec<u8>],
) -> bool {
    if let Some(snap) = snapshot {
        let Ok(meta) = LoroDoc::decode_import_blob_meta(snap, false) else {
            return false;
        };
        if !vv_covers(confirmed_vv, &meta.partial_end_vv) {
            return false;
        }
    }
    for upd in updates {
        let Ok(meta) = LoroDoc::decode_import_blob_meta(upd, false) else {
            return false;
        };
        if !vv_covers(confirmed_vv, &meta.partial_end_vv) {
            return false;
        }
    }
    true
}

fn process_loro_doc_blobs(
    session_id: &str,
    snapshot: Option<Vec<u8>>,
    updates: Vec<Vec<u8>>,
    cursor: &CursorLookup,
    fingerprint: DocFingerprint,
    session_meta: Option<&SessionMetaInfo>,
    current_user_id: &str,
    stats: &mut ScanStats,
) -> CachedDocOutcome {
    let mut outcome = CachedDocOutcome {
        fingerprint,
        items: Vec::new(),
        warnings: Vec::new(),
        skipped_other_account: 0,
        skipped_unverified_account: 0,
    };

    // Fast path: callers already ran `blobs_covered_by_cursor_meta` when checking whether
    // Flock session metadata needed to be loaded.
    stats.loro_docs_decoded += 1;
    let doc = LoroDoc::new();
    let mut import_err: Option<String> = None;
    if let Some(snap) = snapshot
        && let Err(err) = doc.import(&snap)
    {
        import_err = Some(err.to_string());
    }
    if import_err.is_none() {
        for upd in updates {
            if let Err(err) = doc.import(&upd) {
                import_err = Some(err.to_string());
                break;
            }
        }
    }
    if let Some(detail) = import_err {
        outcome.warnings.push(StableSourceWarning {
            code: "corrupt_doc".to_owned(),
            session_id: Some(session_id.to_owned()),
            detail,
        });
        return outcome;
    }

    let current_vv = doc.state_vv();
    let (confirmed_ids, sync_state): (HashSet<String>, &'static str) = match cursor {
        CursorLookup::Confirmed {
            vv: confirmed_vv, ..
        } => {
            if vv_covers(confirmed_vv, &current_vv) {
                return outcome;
            }
            let frontiers = doc.vv_to_frontiers(confirmed_vv);
            match doc.fork_at(&frontiers) {
                Ok(base_doc) => {
                    let ids = doc_history_entries(&base_doc)
                        .into_iter()
                        .filter_map(|e| e.get("id").and_then(Value::as_str).map(ToOwned::to_owned))
                        .collect();
                    (ids, SYNC_STATE_UNSYNCED)
                }
                Err(err) => {
                    outcome.warnings.push(StableSourceWarning {
                        code: "corrupt_cursor".to_owned(),
                        session_id: Some(session_id.to_owned()),
                        detail: err.to_string(),
                    });
                    (HashSet::new(), SYNC_STATE_UNKNOWN)
                }
            }
        }
        CursorLookup::Corrupt(detail) => {
            outcome.warnings.push(StableSourceWarning {
                code: "corrupt_cursor".to_owned(),
                session_id: Some(session_id.to_owned()),
                detail: detail.clone(),
            });
            (HashSet::new(), SYNC_STATE_UNKNOWN)
        }
        CursorLookup::NoneWithOtherCursors => (HashSet::new(), SYNC_STATE_UNSYNCED),
        CursorLookup::NoneNoCursors => {
            outcome.warnings.push(StableSourceWarning {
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
            &mut outcome.skipped_other_account,
            &mut outcome.skipped_unverified_account,
        ) {
            continue;
        }
        let text = extract_entry_text(&entry);
        if text.trim().is_empty() {
            continue;
        }
        outcome.items.push(StableUnsyncedItem {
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

    outcome
}

fn assemble_loro_result(doc_cache: &BTreeMap<String, CachedDocOutcome>) -> StableSourceResult {
    let mut result = StableSourceResult::absent();
    for outcome in doc_cache.values() {
        result.items.extend(outcome.items.iter().cloned());
        result.warnings.extend(outcome.warnings.iter().cloned());
        result.skipped_other_account += outcome.skipped_other_account;
        result.skipped_unverified_account += outcome.skipped_unverified_account;
    }
    result.finalize()
}

fn scan_loro_sqlite_once(
    source_db: &Path,
    current_user_id: &str,
    cached_docs: Option<&BTreeMap<String, CachedDocOutcome>>,
    cancel: Option<&AtomicBool>,
    stats: &mut ScanStats,
) -> Result<
    (
        StableSourceResult,
        HashMap<String, SessionMetaInfo>,
        BTreeMap<String, CachedDocOutcome>,
    ),
    (&'static str, String),
> {
    let conn = open_immutable_sqlite(source_db).map_err(|e| ("corrupt", e))?;
    let has_docs = table_exists(&conn, "docs");
    let has_updates = table_exists(&conn, "doc_updates");
    if !has_docs && !has_updates {
        if let Err(err) = conn.query_row("SELECT 1 FROM sqlite_master LIMIT 1", [], |_r| Ok(())) {
            return Err(("corrupt", err.to_string()));
        }
        let meta_map = load_meta_sessions_sqlite(&conn);
        return Ok((
            StableSourceResult::absent().finalize(),
            meta_map,
            BTreeMap::new(),
        ));
    }

    // 1. Load tiny cursor tables once.
    let (cursor_map, has_any_remote_cursors) =
        if table_exists(&conn, "doc_cursor_urls") && table_exists(&conn, "remote_cursors") {
            let doc_urls = conn
                .prepare("SELECT doc_id, stream_url FROM doc_cursor_urls")
                .and_then(|mut s| {
                    s.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                        .collect::<Result<Vec<_>, _>>()
                })
                .map_err(|e| ("corrupt", e.to_string()))?;
            let remote_rows = conn
            .prepare(
                "SELECT stream_url, server_lower_bound_version, updated_at_ms FROM remote_cursors",
            )
            .and_then(|mut s| {
                s.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        (r.get::<_, String>(1)?, r.get::<_, i64>(2)?),
                    ))
                })?
                .collect::<Result<HashMap<_, _>, _>>()
            })
            .map_err(|e| ("corrupt", e.to_string()))?;
            build_cursor_map(doc_urls, remote_rows)
        } else {
            (HashMap::new(), false)
        };

    if is_cancelled(cancel) {
        stats.cancelled = true;
        return Err(("cancelled", "Scan cancelled".to_owned()));
    }

    // 2. Collect doc_updates aggregates once (tiny index scan).
    let mut updates_agg: BTreeMap<String, (u64, Option<i64>)> = BTreeMap::new();
    if has_updates {
        let mut stmt = conn
            .prepare(
                "SELECT doc_id, COUNT(*), MAX(id) FROM doc_updates WHERE doc_id LIKE 'session-%' GROUP BY doc_id",
            )
            .map_err(|e| ("corrupt", e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1).unwrap_or(0).max(0) as u64,
                    r.get::<_, Option<i64>>(2)?,
                ))
            })
            .map_err(|e| ("corrupt", e.to_string()))?;
        for row in rows {
            if is_cancelled(cancel) {
                stats.cancelled = true;
                return Err(("cancelled", "Scan cancelled".to_owned()));
            }
            let (doc_id, count, max_id) = row.map_err(|e| ("corrupt", e.to_string()))?;
            updates_agg.insert(doc_id, (count, max_id));
        }
    }

    let mut next_doc_cache: BTreeMap<String, CachedDocOutcome> = BTreeMap::new();
    let mut loaded_meta: Option<HashMap<String, SessionMetaInfo>> = None;
    let is_cold = cached_docs.is_none_or(BTreeMap::is_empty);

    if is_cold && has_docs {
        // Cold scan: stream `docs` ONCE in physical column order (doc_id, snapshot, updated_at,
        // snapshot_digest) so SQLite does not re-walk snapshot overflow chains per column.
        let has_digest = table_has_column(&conn, "docs", "snapshot_digest");
        let sql = if has_digest {
            "SELECT doc_id, snapshot, updated_at, snapshot_digest FROM docs WHERE doc_id LIKE 'session-%'"
        } else {
            "SELECT doc_id, snapshot, updated_at, NULL FROM docs WHERE doc_id LIKE 'session-%'"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| ("corrupt", e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Vec<u8>>(1)?,
                    r.get::<_, Option<i64>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|e| ("corrupt", e.to_string()))?;

        let mut seen_doc_ids = HashSet::new();
        for row in rows {
            if is_cancelled(cancel) {
                stats.cancelled = true;
                return Err(("cancelled", "Scan cancelled".to_owned()));
            }
            let (doc_id, snap, updated_at, snapshot_digest) =
                row.map_err(|e| ("corrupt", e.to_string()))?;
            let Some(session_id) = doc_id.strip_prefix("session-").filter(|s| !s.is_empty()) else {
                continue;
            };
            seen_doc_ids.insert(doc_id.clone());
            stats.loro_docs_total += 1;
            let (update_count, max_update_id) =
                updates_agg.get(&doc_id).copied().unwrap_or((0, None));
            let cursor = resolve_cursor_for_doc(&cursor_map, &doc_id, has_any_remote_cursors);
            let fingerprint = DocFingerprint {
                updated_at,
                snapshot_digest,
                snapshot_len: snap.len() as u64,
                update_count,
                max_update_id,
                cursor_key: cursor.cache_key(),
            };

            let mut updates = Vec::new();
            let mut import_err: Option<String> = None;
            if update_count > 0 && has_updates {
                match conn
                    .prepare_cached(
                        "SELECT update_data FROM doc_updates WHERE doc_id = ?1 ORDER BY id ASC",
                    )
                    .and_then(|mut s| {
                        s.query_map([&doc_id], |r| r.get::<_, Vec<u8>>(0))?
                            .collect::<Result<Vec<_>, _>>()
                    }) {
                    Ok(list) => updates = list,
                    Err(err) => import_err = Some(err.to_string()),
                }
            }
            if let Some(detail) = import_err {
                let sid = session_id.to_owned();
                next_doc_cache.insert(
                    doc_id,
                    CachedDocOutcome {
                        fingerprint,
                        items: Vec::new(),
                        warnings: vec![StableSourceWarning {
                            code: "corrupt_doc".to_owned(),
                            session_id: Some(sid),
                            detail,
                        }],
                        skipped_other_account: 0,
                        skipped_unverified_account: 0,
                    },
                );
                continue;
            }
            if let CursorLookup::Confirmed {
                vv: confirmed_vv, ..
            } = &cursor
            {
                stats.loro_docs_meta_checked += 1;
                if blobs_covered_by_cursor_meta(confirmed_vv, Some(&snap), &updates) {
                    next_doc_cache.insert(
                        doc_id,
                        CachedDocOutcome {
                            fingerprint,
                            items: Vec::new(),
                            warnings: Vec::new(),
                            skipped_other_account: 0,
                            skipped_unverified_account: 0,
                        },
                    );
                    continue;
                }
            }
            let meta_map = loaded_meta.get_or_insert_with(|| load_meta_sessions_sqlite(&conn));
            let outcome = process_loro_doc_blobs(
                session_id,
                Some(snap),
                updates,
                &cursor,
                fingerprint,
                meta_map.get(session_id),
                current_user_id,
                stats,
            );
            next_doc_cache.insert(doc_id, outcome);
        }

        // Handle update-only docs with no snapshot row in `docs`.
        for (doc_id, (update_count, max_update_id)) in updates_agg {
            if seen_doc_ids.contains(&doc_id) {
                continue;
            }
            if is_cancelled(cancel) {
                stats.cancelled = true;
                return Err(("cancelled", "Scan cancelled".to_owned()));
            }
            let Some(session_id) = doc_id.strip_prefix("session-").filter(|s| !s.is_empty()) else {
                continue;
            };
            stats.loro_docs_total += 1;
            let cursor = resolve_cursor_for_doc(&cursor_map, &doc_id, has_any_remote_cursors);
            let fingerprint = DocFingerprint {
                updated_at: None,
                snapshot_digest: None,
                snapshot_len: 0,
                update_count,
                max_update_id,
                cursor_key: cursor.cache_key(),
            };
            let updates = conn
                .prepare_cached(
                    "SELECT update_data FROM doc_updates WHERE doc_id = ?1 ORDER BY id ASC",
                )
                .and_then(|mut s| {
                    s.query_map([&doc_id], |r| r.get::<_, Vec<u8>>(0))?
                        .collect::<Result<Vec<_>, _>>()
                })
                .map_err(|e| ("corrupt", e.to_string()))?;
            if let CursorLookup::Confirmed {
                vv: confirmed_vv, ..
            } = &cursor
            {
                stats.loro_docs_meta_checked += 1;
                if blobs_covered_by_cursor_meta(confirmed_vv, None, &updates) {
                    next_doc_cache.insert(
                        doc_id,
                        CachedDocOutcome {
                            fingerprint,
                            items: Vec::new(),
                            warnings: Vec::new(),
                            skipped_other_account: 0,
                            skipped_unverified_account: 0,
                        },
                    );
                    continue;
                }
            }
            let meta_map = loaded_meta.get_or_insert_with(|| load_meta_sessions_sqlite(&conn));
            let outcome = process_loro_doc_blobs(
                session_id,
                None,
                updates,
                &cursor,
                fingerprint,
                meta_map.get(session_id),
                current_user_id,
                stats,
            );
            next_doc_cache.insert(doc_id, outcome);
        }

        let result = assemble_loro_result(&next_doc_cache);
        let meta_map = loaded_meta.unwrap_or_else(|| {
            if !result.items.is_empty() {
                load_meta_sessions_sqlite(&conn)
            } else {
                HashMap::new()
            }
        });
        return Ok((result, meta_map, next_doc_cache));
    }

    // Incremental scan: read metadata only first to reuse unchanged per-doc cache entries.
    let mut meta_rows: BTreeMap<String, DocRowMeta> = BTreeMap::new();
    if has_docs {
        let has_digest = table_has_column(&conn, "docs", "snapshot_digest");
        let sql = if has_digest {
            "SELECT doc_id, updated_at, snapshot_digest, LENGTH(snapshot) FROM docs WHERE doc_id LIKE 'session-%'"
        } else {
            "SELECT doc_id, updated_at, NULL, LENGTH(snapshot) FROM docs WHERE doc_id LIKE 'session-%'"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| ("corrupt", e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
                ))
            })
            .map_err(|e| ("corrupt", e.to_string()))?;
        for row in rows {
            if is_cancelled(cancel) {
                stats.cancelled = true;
                return Err(("cancelled", "Scan cancelled".to_owned()));
            }
            let (doc_id, updated_at, snapshot_digest, snapshot_len) =
                row.map_err(|e| ("corrupt", e.to_string()))?;
            let entry = meta_rows.entry(doc_id).or_default();
            entry.has_snapshot = true;
            entry.updated_at = updated_at;
            entry.snapshot_digest = snapshot_digest;
            entry.snapshot_len = snapshot_len;
        }
    }

    for (doc_id, (count, max_id)) in updates_agg {
        let entry = meta_rows.entry(doc_id).or_default();
        entry.update_count = count;
        entry.max_update_id = max_id;
    }

    stats.loro_docs_total = meta_rows.len();

    for (doc_id, row_meta) in meta_rows {
        if is_cancelled(cancel) {
            stats.cancelled = true;
            return Err(("cancelled", "Scan cancelled".to_owned()));
        }
        let Some(session_id) = doc_id.strip_prefix("session-").filter(|s| !s.is_empty()) else {
            continue;
        };
        let cursor = resolve_cursor_for_doc(&cursor_map, &doc_id, has_any_remote_cursors);
        let fingerprint = DocFingerprint {
            updated_at: row_meta.updated_at,
            snapshot_digest: row_meta.snapshot_digest,
            snapshot_len: row_meta.snapshot_len,
            update_count: row_meta.update_count,
            max_update_id: row_meta.max_update_id,
            cursor_key: cursor.cache_key(),
        };

        if let Some(prev) = cached_docs.and_then(|m| m.get(&doc_id))
            && prev.fingerprint == fingerprint
        {
            stats.loro_docs_cached += 1;
            next_doc_cache.insert(doc_id, prev.clone());
            continue;
        }

        let mut snapshot = None;
        let mut import_err: Option<String> = None;
        if row_meta.has_snapshot && has_docs {
            match conn
                .query_row(
                    "SELECT snapshot FROM docs WHERE doc_id = ?1",
                    [&doc_id],
                    |r| r.get::<_, Vec<u8>>(0),
                )
                .optional()
            {
                Ok(blob) => snapshot = blob,
                Err(err) => import_err = Some(err.to_string()),
            }
        }
        let mut updates = Vec::new();
        if import_err.is_none() && row_meta.update_count > 0 && has_updates {
            match conn
                .prepare("SELECT update_data FROM doc_updates WHERE doc_id = ?1 ORDER BY id ASC")
                .and_then(|mut s| {
                    s.query_map([&doc_id], |r| r.get::<_, Vec<u8>>(0))?
                        .collect::<Result<Vec<_>, _>>()
                }) {
                Ok(list) => updates = list,
                Err(err) => import_err = Some(err.to_string()),
            }
        }

        if let Some(detail) = import_err {
            let sid = session_id.to_owned();
            next_doc_cache.insert(
                doc_id,
                CachedDocOutcome {
                    fingerprint,
                    items: Vec::new(),
                    warnings: vec![StableSourceWarning {
                        code: "corrupt_doc".to_owned(),
                        session_id: Some(sid),
                        detail,
                    }],
                    skipped_other_account: 0,
                    skipped_unverified_account: 0,
                },
            );
            continue;
        }

        // Fast metadata check avoids loading Flock session meta when synced.
        if let CursorLookup::Confirmed {
            vv: confirmed_vv, ..
        } = &cursor
        {
            stats.loro_docs_meta_checked += 1;
            if blobs_covered_by_cursor_meta(confirmed_vv, snapshot.as_deref(), &updates) {
                next_doc_cache.insert(
                    doc_id,
                    CachedDocOutcome {
                        fingerprint,
                        items: Vec::new(),
                        warnings: Vec::new(),
                        skipped_other_account: 0,
                        skipped_unverified_account: 0,
                    },
                );
                continue;
            }
        }

        let meta_map = loaded_meta.get_or_insert_with(|| load_meta_sessions_sqlite(&conn));
        let outcome = process_loro_doc_blobs(
            session_id,
            snapshot,
            updates,
            &cursor,
            fingerprint,
            meta_map.get(session_id),
            current_user_id,
            stats,
        );
        next_doc_cache.insert(doc_id, outcome);
    }

    let result = assemble_loro_result(&next_doc_cache);
    let meta_map = loaded_meta.unwrap_or_else(|| {
        if !result.items.is_empty() {
            load_meta_sessions_sqlite(&conn)
        } else {
            HashMap::new()
        }
    });
    Ok((result, meta_map, next_doc_cache))
}

fn scan_loro_wal_once(
    source_db: &Path,
    wal_path: &Path,
    current_user_id: &str,
    cached_docs: Option<&BTreeMap<String, CachedDocOutcome>>,
    cancel: Option<&AtomicBool>,
    stats: &mut ScanStats,
) -> Result<
    (
        StableSourceResult,
        HashMap<String, SessionMetaInfo>,
        BTreeMap<String, CachedDocOutcome>,
    ),
    (&'static str, String),
> {
    stats.loro_used_wal_overlay = true;
    let mut db = WalOverlayDb::open(source_db, wal_path, cancel).map_err(|e| {
        if e == "cancelled" {
            stats.cancelled = true;
            ("cancelled", e)
        } else {
            ("corrupt", e)
        }
    })?;
    let res = scan_loro_wal_inner(&mut db, current_user_id, cached_docs, cancel, stats);
    stats.wal_overlay_bytes_read += db.bytes_read;
    res
}

fn scan_loro_wal_inner(
    db: &mut WalOverlayDb,
    current_user_id: &str,
    cached_docs: Option<&BTreeMap<String, CachedDocOutcome>>,
    cancel: Option<&AtomicBool>,
    stats: &mut ScanStats,
) -> Result<
    (
        StableSourceResult,
        HashMap<String, SessionMetaInfo>,
        BTreeMap<String, CachedDocOutcome>,
    ),
    (&'static str, String),
> {
    let map_wal_err = |e: String, stats: &mut ScanStats| -> (&'static str, String) {
        if e == "cancelled" {
            stats.cancelled = true;
            ("cancelled", e)
        } else {
            ("corrupt", e)
        }
    };

    let has_docs = db.table_exists("docs");
    let has_updates = db.table_exists("doc_updates");
    if !has_docs && !has_updates {
        let meta_map = load_meta_sessions_wal(db, cancel);
        return Ok((
            StableSourceResult::absent().finalize(),
            meta_map,
            BTreeMap::new(),
        ));
    }

    // 1. Load tiny cursor tables once.
    let (cursor_map, has_any_remote_cursors) = if let (Some(url_schema), Some(cur_schema)) = (
        db.table("doc_cursor_urls").cloned(),
        db.table("remote_cursors").cloned(),
    ) {
        let doc_id_col = url_schema.columns.iter().position(|c| c == "doc_id");
        let url_col = url_schema.columns.iter().position(|c| c == "stream_url");
        let mut doc_urls = Vec::new();
        if let (Some(dc), Some(uc)) = (doc_id_col, url_col) {
            db.scan_table("doc_cursor_urls", cancel, |_, cols| {
                if let (Some(d), Some(u)) = (
                    cols.get(dc).and_then(SqlValue::as_text),
                    cols.get(uc).and_then(SqlValue::as_text),
                ) {
                    doc_urls.push((d.to_owned(), u.to_owned()));
                }
                Ok(true)
            })
            .map_err(|e| map_wal_err(e, stats))?;
        }
        let r_url_col = cur_schema.columns.iter().position(|c| c == "stream_url");
        let r_vv_col = cur_schema
            .columns
            .iter()
            .position(|c| c == "server_lower_bound_version");
        let r_ts_col = cur_schema.columns.iter().position(|c| c == "updated_at_ms");
        let mut remote_rows = HashMap::new();
        if let (Some(uc), Some(vc), Some(tc)) = (r_url_col, r_vv_col, r_ts_col) {
            db.scan_table("remote_cursors", cancel, |_, cols| {
                if let (Some(u), Some(v), Some(ts)) = (
                    cols.get(uc).and_then(SqlValue::as_text),
                    cols.get(vc).and_then(SqlValue::as_text),
                    cols.get(tc).and_then(SqlValue::as_i64),
                ) {
                    remote_rows.insert(u.to_owned(), (v.to_owned(), ts));
                }
                Ok(true)
            })
            .map_err(|e| map_wal_err(e, stats))?;
        }
        build_cursor_map(doc_urls, remote_rows)
    } else {
        (HashMap::new(), false)
    };

    // 2. Collect per-doc metadata without keeping all blobs in memory.
    let mut meta_rows: BTreeMap<String, DocRowMeta> = BTreeMap::new();
    let docs_schema = db.table("docs").cloned();
    if let Some(ref schema) = docs_schema {
        let doc_id_col = schema
            .columns
            .iter()
            .position(|c| c == "doc_id")
            .ok_or_else(|| ("corrupt", "docs missing doc_id".to_owned()))?;
        let snap_col = schema
            .columns
            .iter()
            .position(|c| c == "snapshot")
            .ok_or_else(|| ("corrupt", "docs missing snapshot".to_owned()))?;
        let upd_col = schema.columns.iter().position(|c| c == "updated_at");
        let dig_col = schema.columns.iter().position(|c| c == "snapshot_digest");
        let rows = db
            .scan_table_projected_doc_meta("docs", doc_id_col, snap_col, upd_col, dig_col, cancel)
            .map_err(|e| map_wal_err(e, stats))?;
        for (doc_id, updated_at, digest, snap_len) in rows {
            let entry = meta_rows.entry(doc_id).or_default();
            entry.has_snapshot = true;
            entry.updated_at = updated_at;
            entry.snapshot_digest = digest;
            entry.snapshot_len = snap_len as u64;
        }
    }

    let updates_schema = db.table("doc_updates").cloned();
    if let Some(ref schema) = updates_schema {
        let id_col = schema.columns.iter().position(|c| c == "id");
        let doc_id_col = schema
            .columns
            .iter()
            .position(|c| c == "doc_id")
            .ok_or_else(|| ("corrupt", "doc_updates missing doc_id".to_owned()))?;
        db.scan_table("doc_updates", cancel, |rowid, cols| {
            let Some(doc_id) = cols.get(doc_id_col).and_then(SqlValue::as_text) else {
                return Ok(true);
            };
            if !doc_id.starts_with("session-") {
                return Ok(true);
            }
            let id = id_col
                .and_then(|i| cols.get(i).and_then(SqlValue::as_i64))
                .unwrap_or(rowid);
            let entry = meta_rows.entry(doc_id.to_owned()).or_default();
            entry.update_count += 1;
            entry.max_update_id = Some(entry.max_update_id.map_or(id, |m| m.max(id)));
            Ok(true)
        })
        .map_err(|e| map_wal_err(e, stats))?;
    }

    stats.loro_docs_total = meta_rows.len();

    // Determine which docs need blob reads (cache misses).
    let mut next_doc_cache: BTreeMap<String, CachedDocOutcome> = BTreeMap::new();
    let mut pending_docs: BTreeMap<String, (DocFingerprint, CursorLookup)> = BTreeMap::new();

    for (doc_id, row_meta) in meta_rows {
        if !doc_id
            .strip_prefix("session-")
            .is_some_and(|s| !s.is_empty())
        {
            continue;
        }
        let cursor = resolve_cursor_for_doc(&cursor_map, &doc_id, has_any_remote_cursors);
        let fingerprint = DocFingerprint {
            updated_at: row_meta.updated_at,
            snapshot_digest: row_meta.snapshot_digest,
            snapshot_len: row_meta.snapshot_len,
            update_count: row_meta.update_count,
            max_update_id: row_meta.max_update_id,
            cursor_key: cursor.cache_key(),
        };
        if let Some(prev) = cached_docs.and_then(|m| m.get(&doc_id))
            && prev.fingerprint == fingerprint
        {
            stats.loro_docs_cached += 1;
            next_doc_cache.insert(doc_id, prev.clone());
        } else {
            pending_docs.insert(doc_id, (fingerprint, cursor));
        }
    }

    if !pending_docs.is_empty() {
        // Fetch blobs for all cache-missed docs in ONE pass per table (avoiding N * DB scans).
        let mut snapshots: HashMap<String, Vec<u8>> = HashMap::new();
        if let Some(ref schema) = docs_schema {
            let doc_id_col = schema
                .columns
                .iter()
                .position(|c| c == "doc_id")
                .ok_or_else(|| ("corrupt", "docs missing doc_id".to_owned()))?;
            let snap_col = schema
                .columns
                .iter()
                .position(|c| c == "snapshot")
                .ok_or_else(|| ("corrupt", "docs missing snapshot".to_owned()))?;
            db.scan_table("docs", cancel, |_, cols| {
                let Some(doc_id) = cols.get(doc_id_col).and_then(SqlValue::as_text) else {
                    return Ok(true);
                };
                if pending_docs.contains_key(doc_id) {
                    let key = doc_id.to_owned();
                    if let Some(blob) = cols.into_iter().nth(snap_col).and_then(SqlValue::into_blob)
                    {
                        snapshots.insert(key, blob);
                    }
                }
                Ok(true)
            })
            .map_err(|e| map_wal_err(e, stats))?;
        }

        let mut updates_map: HashMap<String, Vec<(i64, Vec<u8>)>> = HashMap::new();
        if let Some(ref schema) = updates_schema {
            let id_col = schema.columns.iter().position(|c| c == "id");
            let doc_id_col = schema
                .columns
                .iter()
                .position(|c| c == "doc_id")
                .ok_or_else(|| ("corrupt", "doc_updates missing doc_id".to_owned()))?;
            let upd_col = schema
                .columns
                .iter()
                .position(|c| c == "update_data")
                .ok_or_else(|| ("corrupt", "doc_updates missing update_data".to_owned()))?;
            db.scan_table("doc_updates", cancel, |rowid, cols| {
                let Some(doc_id) = cols.get(doc_id_col).and_then(SqlValue::as_text) else {
                    return Ok(true);
                };
                if pending_docs.contains_key(doc_id) {
                    let key = doc_id.to_owned();
                    let id = id_col
                        .and_then(|i| cols.get(i).and_then(SqlValue::as_i64))
                        .unwrap_or(rowid);
                    if let Some(blob) = cols.into_iter().nth(upd_col).and_then(SqlValue::into_blob)
                    {
                        updates_map.entry(key).or_default().push((id, blob));
                    }
                }
                Ok(true)
            })
            .map_err(|e| map_wal_err(e, stats))?;
        }

        let mut loaded_meta: Option<HashMap<String, SessionMetaInfo>> = None;
        for (doc_id, (fingerprint, cursor)) in pending_docs {
            if is_cancelled(cancel) {
                stats.cancelled = true;
                return Err(("cancelled", "Scan cancelled".to_owned()));
            }
            let Some(session_id) = doc_id.strip_prefix("session-").filter(|s| !s.is_empty()) else {
                continue;
            };
            let snapshot = snapshots.remove(&doc_id);
            let mut updates_sorted = updates_map.remove(&doc_id).unwrap_or_default();
            updates_sorted.sort_by_key(|(id, _)| *id);
            let updates: Vec<Vec<u8>> = updates_sorted.into_iter().map(|(_, b)| b).collect();

            if let CursorLookup::Confirmed {
                vv: confirmed_vv, ..
            } = &cursor
            {
                stats.loro_docs_meta_checked += 1;
                if blobs_covered_by_cursor_meta(confirmed_vv, snapshot.as_deref(), &updates) {
                    next_doc_cache.insert(
                        doc_id,
                        CachedDocOutcome {
                            fingerprint,
                            items: Vec::new(),
                            warnings: Vec::new(),
                            skipped_other_account: 0,
                            skipped_unverified_account: 0,
                        },
                    );
                    continue;
                }
            }

            let meta_map = loaded_meta.get_or_insert_with(|| load_meta_sessions_wal(db, cancel));
            let outcome = process_loro_doc_blobs(
                session_id,
                snapshot,
                updates,
                &cursor,
                fingerprint,
                meta_map.get(session_id),
                current_user_id,
                stats,
            );
            next_doc_cache.insert(doc_id, outcome);
        }

        let result = assemble_loro_result(&next_doc_cache);
        let meta_map = loaded_meta.unwrap_or_default();
        return Ok((result, meta_map, next_doc_cache));
    }

    let result = assemble_loro_result(&next_doc_cache);
    Ok((result, HashMap::new(), next_doc_cache))
}

fn scan_loro_source(
    data_dir: &Path,
    workspace_id: &str,
    current_user_id: &str,
    cached: Option<&CachedSourceEntry>,
    cancel: Option<&AtomicBool>,
    stats: &mut ScanStats,
) -> (
    StableSourceResult,
    HashMap<String, SessionMetaInfo>,
    Option<CachedSourceEntry>,
) {
    let source_db = data_dir
        .join("loro-repo")
        .join(workspace_id)
        .join("repo.sqlite3");
    let wal_path = match validate_source_paths(data_dir, &source_db) {
        SourceOpenOutcome::Absent => return (StableSourceResult::absent(), HashMap::new(), None),
        SourceOpenOutcome::Failed { code, detail } => {
            return (
                StableSourceResult::error(code, detail),
                HashMap::new(),
                None,
            );
        }
        SourceOpenOutcome::Ready(p) => p,
    };

    for _attempt in 0..MAX_SNAPSHOT_RETRIES {
        if is_cancelled(cancel) {
            stats.cancelled = true;
            return (StableSourceResult::cancelled(), HashMap::new(), None);
        }
        let Some(before_stamp) = read_source_stamp(&source_db) else {
            return (StableSourceResult::absent(), HashMap::new(), None);
        };

        // Source-level cache hit: zero DB opens, zero bytes read, zero docs decoded.
        if let Some(prev) = cached
            && prev.stamp == before_stamp
            && prev.result.error.is_none()
        {
            stats.loro_cache_hit = true;
            return (prev.result.clone(), HashMap::new(), Some(prev.clone()));
        }

        let wal_dirty = before_stamp.wal.as_ref().is_some_and(|w| w.len > 0);
        let outcome = if wal_dirty {
            scan_loro_wal_once(
                &source_db,
                &wal_path,
                current_user_id,
                cached.map(|c| &c.loro_docs),
                cancel,
                stats,
            )
        } else {
            scan_loro_sqlite_once(
                &source_db,
                current_user_id,
                cached.map(|c| &c.loro_docs),
                cancel,
                stats,
            )
        };

        let after_stamp = read_source_stamp(&source_db);
        if after_stamp.as_ref() != Some(&before_stamp) {
            continue;
        }

        return match outcome {
            Ok((result, meta_map, doc_cache)) => {
                let entry = CachedSourceEntry {
                    stamp: before_stamp,
                    result: result.clone(),
                    loro_docs: doc_cache,
                };
                (result, meta_map, Some(entry))
            }
            Err((code, detail)) => (
                StableSourceResult::error(code, detail),
                HashMap::new(),
                None,
            ),
        };
    }

    (
        StableSourceResult::error(
            "in_use",
            "Database changed continuously during read scan".to_owned(),
        ),
        HashMap::new(),
        None,
    )
}

// ---------------------------------------------------------------------------
// Read-only Roost Storage adapter (works over both immutable SQLite & WalOverlayDb)
// ---------------------------------------------------------------------------

mod roost_ro;
use roost_ro::scan_roost_source;

#[cfg(test)]
#[path = "stable_unsynced/tests.rs"]
mod tests;
