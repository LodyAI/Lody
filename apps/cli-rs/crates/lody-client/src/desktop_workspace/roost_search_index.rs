//! Local, rebuildable SQLite FTS5 content index for Roost Sessions in plaintext cloud
//! and local workspaces (`specs/conversation-search.md`, draft).
//!
//! Guarantees:
//! - Strictly local derived cache under `<native_repo_data_dir>/roost-search/<hex(ws)>.db`.
//! - Never uploaded, replicated, or included in Streams traffic; no wire format changes.
//! - Feeds incrementally per turn from `ReadMode::LocalOnly` Roost history without downloading
//!   remote rooms. Any partial/failed read leaves `event_cursor` unadvanced for retry.
//! - Encrypted or unverified workspaces are never indexed (caller enforces fail-closed mode check).
//! - Background per-workspace worker keeps queries/status non-blocking and reports live
//!   `building` / `pending_sessions` / `unsynced_sessions` / `covered_since`.
//! - SQLite `secure_delete = ON`, FTS5 `secure-delete`, truncating WAL checkpoints on deletes,
//!   persisted pending-drop markers for crash recovery, and epoch/generation fencing so late
//!   writes can never resurrect a dropped workspace or deleted session.
//! - Logs carry counts and durations only — never queries or snippets.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{RepoError, RoostQuery, WireValue};
use loro_repo_client::{ClientError, Namespace, ReadMode, RoostHandle};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use unicode_normalization::UnicodeNormalization as _;

#[cfg(feature = "sqlite-store")]
use rusqlite::{Connection, OpenFlags, params};

use super::search::{atomic_write_json, remove_file_if_present};
use crate::rooms::{json_from_wire_value, session_roost_id};
use crate::roost_index_client::{next_suppressed, read_roost_event_cursor};
use crate::session_sync_roost::fetch_roost_turns_batch;
use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, reconstruct_roost_entries_detailed_with_options,
};

const ROOST_SEARCH_DIR: &str = "roost-search";
const PENDING_ROOST_DROPS_DIR: &str = "pending-roost-search-drops";
const ROOST_TRACKED_WORKSPACES_DIR: &str = "roost-search-workspaces";
const HEADER_BATCH_LIMIT: usize = 128;
const EVENTS_BATCH_LIMIT: usize = 128;
const MAX_LOCAL_HEADERS_PER_SESSION: usize = 50_000;
const MAX_FIELD_CHARS: usize = 128 * 1024;
const MS_PER_DAY: f64 = 86_400_000.0;
const RECENCY_DECAY_HALF_LIFE_DAYS: f64 = 30.0;
const WORKER_IDLE_POLL_MS: u64 = 2_000;
const WORKER_IDLE_EXIT_POLLS: u32 = 3;

const WEIGHT_USER: f64 = 2.0;
const WEIGHT_PLAN: f64 = 1.4;
const WEIGHT_ASSISTANT: f64 = 1.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RoostSearchOrder {
    Recent,
    Relevant,
}

#[derive(Debug, Clone)]
pub(super) struct RoostSearchSnippet {
    pub text: String,
    pub highlights: Vec<[u32; 2]>,
}

#[derive(Debug, Clone)]
pub(super) struct RoostSearchHit {
    pub message_id: String,
    pub source: &'static str,
    pub time: u64,
    pub score: f64,
    pub snippet: Option<RoostSearchSnippet>,
}

#[derive(Debug, Clone)]
pub(super) struct RoostSearchGroup {
    pub session_id: String,
    pub latest_hit_time: u64,
    pub hit_count: u64,
    pub hit_count_capped: bool,
    pub hits: Vec<RoostSearchHit>,
}

#[derive(Debug, Clone, Default)]
pub(super) struct RoostSearchStatus {
    pub indexed_sessions: u64,
    pub total_local_sessions: u64,
    pub total_readable_sessions: u64,
    pub unsynced_sessions: u64,
    pub pending_sessions: u64,
    pub covered_since: Option<u64>,
    pub building: bool,
}

#[derive(Debug, Clone)]
pub(super) struct SearchableEntry {
    pub message_id: String,
    pub source: &'static str,
    pub time_ms: u64,
    pub raw_text: String,
    pub folded_text: String,
}

#[derive(Debug, Clone)]
struct TurnLinkRow {
    turn_id: String,
    primary_id: String,
    message_id: String,
    is_primary: bool,
}

// ---------------------------------------------------------------------------
// Text folding, C1 extraction, snippet generation & highlight offsets
// ---------------------------------------------------------------------------

/// Applies Unicode NFKC normalization, lowercase case folding, and Traditional-to-Simplified
/// Chinese folding (matching `specs/conversation-search.md`).
pub(super) fn fold_for_search(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let nfkc: String = input.nfkc().collect();
    let lower = nfkc.to_lowercase();
    fast2s::convert(&lower)
}

fn split_query_terms(query: &str) -> Vec<String> {
    fold_for_search(query)
        .split_whitespace()
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn truncate_chars(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

fn parse_entry_time_ms(entry: &Value) -> u64 {
    if let Some(raw) = entry.get("timestamp") {
        if let Some(s) = raw.as_str()
            && let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s.trim())
        {
            return dt.timestamp_millis().max(0) as u64;
        }
        if let Some(n) = raw.as_u64() {
            return n;
        }
        if let Some(f) = raw.as_f64()
            && f.is_finite()
            && f >= 0.0
        {
            return f as u64;
        }
    }
    entry.get("createdAt").and_then(Value::as_u64).unwrap_or(0)
}

/// Extracts only Spec C1 searchable text from a reconstructed Roost entry:
/// user text, assistant text, and plans (`proposed_plan.markdown`, `plan.entries[*].content`,
/// and `entry.plan[*].content`). Reasoning/thinking and tool calls are excluded.
pub(super) fn extract_searchable_entries(entry: &Value) -> Vec<SearchableEntry> {
    let Some(message_id) = entry
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    let role = entry.get("role").and_then(Value::as_str).unwrap_or("");
    let time_ms = parse_entry_time_ms(entry);

    let mut user_parts: Vec<&str> = Vec::new();
    let mut assistant_parts: Vec<&str> = Vec::new();
    let mut plan_parts: Vec<&str> = Vec::new();

    if let Some(items) = entry.get("items").and_then(Value::as_array) {
        for item in items {
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            match item_type {
                "text" => {
                    if let Some(text) = item.get("text").and_then(Value::as_str)
                        && !text.trim().is_empty()
                    {
                        if role == "user" {
                            user_parts.push(text);
                        } else if role == "assistant" {
                            assistant_parts.push(text);
                        }
                    }
                }
                "proposed_plan" => {
                    if let Some(md) = item.get("markdown").and_then(Value::as_str)
                        && !md.trim().is_empty()
                    {
                        plan_parts.push(md);
                    }
                }
                "plan" => {
                    if let Some(entries) = item.get("entries").and_then(Value::as_array) {
                        for plan_item in entries {
                            if let Some(content) = plan_item.get("content").and_then(Value::as_str)
                                && !content.trim().is_empty()
                            {
                                plan_parts.push(content);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    if let Some(plans) = entry.get("plan").and_then(Value::as_array) {
        for plan_item in plans {
            if let Some(content) = plan_item.get("content").and_then(Value::as_str)
                && !content.trim().is_empty()
            {
                plan_parts.push(content);
            }
        }
    }

    let mut out = Vec::new();
    for (source, parts) in [
        ("user", user_parts),
        ("plan", plan_parts),
        ("assistant", assistant_parts),
    ] {
        if parts.is_empty() {
            continue;
        }
        let joined = parts.join("\n");
        let clipped = truncate_chars(&joined, MAX_FIELD_CHARS);
        let folded = fold_for_search(clipped);
        if folded.trim().is_empty() {
            continue;
        }
        out.push(SearchableEntry {
            message_id: message_id.to_owned(),
            source,
            time_ms,
            raw_text: clipped.to_owned(),
            folded_text: folded,
        });
    }
    out
}

/// Builds a compact snippet around the first match with UTF-16 code-unit highlight intervals
/// matching `command-palette-view.tsx` (`text.slice(start, end)`).
pub(super) fn build_snippet(
    raw_text: &str,
    folded_terms: &[String],
    max_chars: usize,
) -> RoostSearchSnippet {
    if raw_text.is_empty() || max_chars == 0 {
        return RoostSearchSnippet {
            text: String::new(),
            highlights: Vec::new(),
        };
    }

    let mut folded = String::with_capacity(raw_text.len());
    let mut char_map: Vec<(usize, usize)> = Vec::new();
    for (raw_byte_idx, ch) in raw_text.char_indices() {
        let mut buf = [0u8; 4];
        let piece = fold_for_search(ch.encode_utf8(&mut buf));
        let start = folded.len();
        folded.push_str(&piece);
        for (off, _) in piece.char_indices() {
            char_map.push((start + off, raw_byte_idx));
        }
    }

    let raw_byte_for_folded = |fb: usize, is_end: bool| -> usize {
        if char_map.is_empty() {
            return 0;
        }
        match char_map.binary_search_by_key(&fb, |(f, _)| *f) {
            Ok(idx) => {
                if is_end {
                    let cur = char_map[idx].1;
                    raw_text[cur..]
                        .chars()
                        .next()
                        .map_or(raw_text.len(), |c| cur + c.len_utf8())
                } else {
                    char_map[idx].1
                }
            }
            Err(idx) => {
                if is_end {
                    if idx == 0 {
                        0
                    } else {
                        let cur = char_map[idx - 1].1;
                        raw_text[cur..]
                            .chars()
                            .next()
                            .map_or(raw_text.len(), |c| cur + c.len_utf8())
                    }
                } else if idx >= char_map.len() {
                    raw_text.len()
                } else {
                    char_map[idx].1
                }
            }
        }
    };

    let mut raw_ranges: Vec<(usize, usize)> = Vec::new();
    for term in folded_terms {
        if term.is_empty() {
            continue;
        }
        let mut from = 0;
        while let Some(rel) = folded[from..].find(term.as_str()) {
            let f_start = from + rel;
            let f_end = f_start + term.len();
            let r_start = raw_byte_for_folded(f_start, false);
            let r_end = raw_byte_for_folded(f_end.saturating_sub(1), true);
            if r_end > r_start {
                raw_ranges.push((r_start, r_end.min(raw_text.len())));
            }
            from = f_end;
            if raw_ranges.len() >= 64 {
                break;
            }
        }
    }
    raw_ranges.sort_by_key(|(s, _)| *s);

    let total_chars = raw_text.chars().count();
    let (win_start_byte, win_end_byte, prefix, suffix) = if total_chars <= max_chars {
        (0, raw_text.len(), "", "")
    } else {
        let first_match_byte = raw_ranges.first().map_or(0, |(s, _)| *s);
        let first_match_char = raw_text[..first_match_byte].chars().count();
        let lead = max_chars / 3;
        let win_start_char = first_match_char.saturating_sub(lead);
        let win_end_char = (win_start_char + max_chars).min(total_chars);
        let adjusted_start_char = win_end_char.saturating_sub(max_chars);
        let start_byte = raw_text
            .char_indices()
            .nth(adjusted_start_char)
            .map_or(0, |(i, _)| i);
        let end_byte = raw_text
            .char_indices()
            .nth(win_end_char)
            .map_or(raw_text.len(), |(i, _)| i);
        (
            start_byte,
            end_byte,
            if adjusted_start_char > 0 { "…" } else { "" },
            if win_end_char < total_chars {
                "…"
            } else {
                ""
            },
        )
    };

    let core = &raw_text[win_start_byte..win_end_byte];
    let normalized_core: String = core
        .chars()
        .map(|c| {
            if c == '\n' || c == '\r' || c == '\t' {
                ' '
            } else {
                c
            }
        })
        .collect();
    let snippet_text = format!("{prefix}{normalized_core}{suffix}");
    let prefix_utf16 = prefix.encode_utf16().count() as u32;

    let mut highlights: Vec<[u32; 2]> = Vec::new();
    for (r_start, r_end) in raw_ranges {
        if r_end <= win_start_byte || r_start >= win_end_byte {
            continue;
        }
        let clipped_start = r_start.max(win_start_byte);
        let clipped_end = r_end.min(win_end_byte);
        if clipped_end <= clipped_start {
            continue;
        }
        let u16_start = prefix_utf16
            + raw_text[win_start_byte..clipped_start]
                .encode_utf16()
                .count() as u32;
        let u16_end =
            prefix_utf16 + raw_text[win_start_byte..clipped_end].encode_utf16().count() as u32;
        if let Some(last) = highlights.last_mut()
            && u16_start <= last[1]
        {
            last[1] = last[1].max(u16_end);
        } else {
            highlights.push([u16_start, u16_end]);
        }
    }

    RoostSearchSnippet {
        text: snippet_text,
        highlights,
    }
}

fn source_weight(source: &str) -> f64 {
    match source {
        "user" => WEIGHT_USER,
        "plan" => WEIGHT_PLAN,
        _ => WEIGHT_ASSISTANT,
    }
}

fn compute_score(source: &str, time_ms: u64, now_ms: u64, raw_bm25: f64) -> f64 {
    let base = if raw_bm25 > 0.0 { raw_bm25 } else { 1.0 };
    let age_days = (now_ms.saturating_sub(time_ms) as f64) / MS_PER_DAY;
    let recency = 1.0 / (1.0 + age_days / RECENCY_DECAY_HALF_LIFE_DAYS);
    source_weight(source) * base * recency
}

// ---------------------------------------------------------------------------
// File paths, drop markers & per-workspace lifecycle fencing
// ---------------------------------------------------------------------------

pub(super) fn db_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(ROOST_SEARCH_DIR)
        .join(format!("{}.db", hex::encode(workspace_id.as_bytes())))
}

pub(super) fn pending_drop_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(PENDING_ROOST_DROPS_DIR)
        .join(format!("{}.json", hex::encode(workspace_id.as_bytes())))
}

fn tracked_workspace_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(ROOST_TRACKED_WORKSPACES_DIR)
        .join(format!("{}.json", hex::encode(workspace_id.as_bytes())))
}

fn search_enabled_on_disk(data_dir: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(data_dir.join("conversation-search-setting.json")) else {
        return true;
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|v| v.get("enabled").and_then(Value::as_bool))
        .unwrap_or(true)
}

pub(super) fn list_tracked_roost_search_workspaces(data_dir: &Path) -> Vec<String> {
    let mut out = HashSet::new();
    for dir in [
        data_dir.join(ROOST_TRACKED_WORKSPACES_DIR),
        data_dir.join(PENDING_ROOST_DROPS_DIR),
    ] {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(s) = name.to_str() else {
                continue;
            };
            let Some(hex_part) = s.strip_suffix(".json") else {
                continue;
            };
            if let Ok(bytes) = hex::decode(hex_part)
                && let Ok(ws) = String::from_utf8(bytes)
                && !ws.is_empty()
            {
                out.insert(ws);
            }
        }
    }
    out.into_iter().collect()
}

pub(crate) fn persist_pending_roost_drop(data_dir: &Path, workspace_id: &str) {
    drop(atomic_write_json(
        &pending_drop_path(data_dir, workspace_id),
        &json!({ "workspaceId": workspace_id }),
    ));
}

#[derive(Default)]
struct LiveProgress {
    building: bool,
    pending_sessions: u64,
    unsynced_sessions: u64,
}

struct SyncSnapshot {
    ns: Namespace,
    allowed: HashSet<String>,
    session_times: HashMap<String, u64>,
    now_ms: u64,
}

struct WorkerHandle {
    cancel: CancellationToken,
    join: tokio::task::JoinHandle<()>,
}

struct WorkspaceIndexState {
    epoch: AtomicU64,
    session_gen: AtomicU64,
    disabled: AtomicBool,
    /// Serializes DB writes, session deletes, and workspace drops so no late write can recreate
    /// a dropped index file or resurrect a deleted session.
    write_gate: Mutex<()>,
    deleted_sessions: Mutex<HashMap<String, u64>>,
    progress: Mutex<LiveProgress>,
    snapshot: Mutex<Option<SyncSnapshot>>,
    wake: Notify,
    worker: tokio::sync::Mutex<Option<WorkerHandle>>,
}

impl WorkspaceIndexState {
    fn new() -> Self {
        Self {
            epoch: AtomicU64::new(0),
            session_gen: AtomicU64::new(0),
            disabled: AtomicBool::new(false),
            write_gate: Mutex::new(()),
            deleted_sessions: Mutex::new(HashMap::new()),
            progress: Mutex::new(LiveProgress::default()),
            snapshot: Mutex::new(None),
            wake: Notify::new(),
            worker: tokio::sync::Mutex::new(None),
        }
    }

    fn current_epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }

    fn capture_session_gen(&self) -> u64 {
        self.session_gen.load(Ordering::Acquire)
    }

    fn can_write(&self, data_dir: &Path, ws_id: &str, expected_epoch: u64) -> bool {
        !self.disabled.load(Ordering::Acquire)
            && self.epoch.load(Ordering::Acquire) == expected_epoch
            && search_enabled_on_disk(data_dir)
            && !pending_drop_path(data_dir, ws_id).exists()
    }

    fn is_session_deleted_since(&self, session_id: &str, start_gen: u64) -> bool {
        self.deleted_sessions
            .lock()
            .get(session_id)
            .is_some_and(|&del_gen| del_gen > start_gen)
    }

    fn mark_session_deleted(&self, session_id: &str) {
        let next = self.session_gen.fetch_add(1, Ordering::AcqRel) + 1;
        self.deleted_sessions
            .lock()
            .insert(session_id.to_owned(), next);
    }
}

#[derive(Default)]
struct Coordinator {
    workspaces: Mutex<HashMap<(PathBuf, String), Arc<WorkspaceIndexState>>>,
}

fn coordinator() -> &'static Coordinator {
    static COORD: OnceLock<Coordinator> = OnceLock::new();
    COORD.get_or_init(Coordinator::default)
}

fn workspace_state(data_dir: &Path, ws_id: &str) -> Arc<WorkspaceIndexState> {
    let key = (data_dir.to_path_buf(), ws_id.to_owned());
    let mut guard = coordinator().workspaces.lock();
    Arc::clone(
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(WorkspaceIndexState::new())),
    )
}

fn all_workspace_keys_for_dir(data_dir: &Path) -> Vec<String> {
    let guard = coordinator().workspaces.lock();
    guard
        .keys()
        .filter(|(dir, _)| dir.as_path() == data_dir)
        .map(|(_, ws)| ws.clone())
        .collect()
}

#[derive(Default)]
pub(super) struct RoostSearchCancelRegistry {
    next_id: AtomicU64,
    tokens: Mutex<HashMap<(String, String), (u64, CancellationToken)>>,
}

impl RoostSearchCancelRegistry {
    pub(super) fn register(&self, ws_id: &str, query_id: &str) -> (u64, CancellationToken) {
        let generation = self.next_id.fetch_add(1, Ordering::Relaxed);
        let token = CancellationToken::new();
        let mut guard = self.tokens.lock();
        if let Some((_, prev)) = guard.insert(
            (ws_id.to_owned(), query_id.to_owned()),
            (generation, token.clone()),
        ) {
            prev.cancel();
        }
        (generation, token)
    }

    pub(super) fn finish(&self, ws_id: &str, query_id: &str, generation: u64) {
        let mut guard = self.tokens.lock();
        let key = (ws_id.to_owned(), query_id.to_owned());
        if guard
            .get(&key)
            .is_some_and(|(cur_gen, _)| *cur_gen == generation)
        {
            guard.remove(&key);
        }
    }

    pub(super) fn cancel(&self, ws_id: &str, query_id: &str) {
        if let Some((_, token)) = self
            .tokens
            .lock()
            .remove(&(ws_id.to_owned(), query_id.to_owned()))
        {
            token.cancel();
        }
    }
}

// ---------------------------------------------------------------------------
// SQLite FTS5 implementation (enabled with `sqlite-store` feature)
// ---------------------------------------------------------------------------

#[cfg(feature = "sqlite-store")]
mod sqlite_impl {
    use super::*;

    const SCHEMA_SQL: &str = r#"
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA secure_delete = ON;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS roost_sessions (
            session_id    TEXT PRIMARY KEY,
            event_cursor  INTEGER NOT NULL,
            last_time_ms  INTEGER NOT NULL,
            indexed_at_ms INTEGER NOT NULL,
            turn_count    INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS roost_entries (
            id          INTEGER PRIMARY KEY,
            session_id  TEXT NOT NULL,
            message_id  TEXT NOT NULL,
            source      TEXT NOT NULL,
            time_ms     INTEGER NOT NULL,
            raw_text    TEXT NOT NULL,
            folded_text TEXT NOT NULL,
            UNIQUE(session_id, message_id, source)
        );

        CREATE TABLE IF NOT EXISTS roost_turn_links (
            turn_id     TEXT PRIMARY KEY,
            session_id  TEXT NOT NULL,
            primary_id  TEXT NOT NULL,
            message_id  TEXT NOT NULL,
            is_primary  INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_roost_entries_session ON roost_entries(session_id);
        CREATE INDEX IF NOT EXISTS idx_roost_entries_time ON roost_entries(time_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_roost_turn_links_session ON roost_turn_links(session_id);
        CREATE INDEX IF NOT EXISTS idx_roost_turn_links_primary ON roost_turn_links(primary_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS roost_fts USING fts5(
            folded_text,
            content='roost_entries',
            content_rowid='id',
            tokenize='trigram'
        );

        CREATE TRIGGER IF NOT EXISTS roost_entries_ai AFTER INSERT ON roost_entries BEGIN
            INSERT INTO roost_fts(rowid, folded_text) VALUES (new.id, new.folded_text);
        END;
        CREATE TRIGGER IF NOT EXISTS roost_entries_ad AFTER DELETE ON roost_entries BEGIN
            INSERT INTO roost_fts(roost_fts, rowid, folded_text) VALUES ('delete', old.id, old.folded_text);
        END;
        CREATE TRIGGER IF NOT EXISTS roost_entries_au AFTER UPDATE ON roost_entries BEGIN
            INSERT INTO roost_fts(roost_fts, rowid, folded_text) VALUES ('delete', old.id, old.folded_text);
            INSERT INTO roost_fts(rowid, folded_text) VALUES (new.id, new.folded_text);
        END;
    "#;

    fn internal(err: impl std::fmt::Display) -> PortError {
        PortError::new(PortErrorKind::Internal, err.to_string())
    }

    fn open_db_existing(data_dir: &Path, workspace_id: &str) -> PortResult<Option<Connection>> {
        let path = db_path(data_dir, workspace_id);
        if !path.exists() {
            return Ok(None);
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&path, flags).map_err(internal)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(internal)?;
        conn.execute_batch(SCHEMA_SQL).map_err(internal)?;
        drop(conn.execute(
            "INSERT INTO roost_fts(roost_fts, rank) VALUES ('secure-delete', 1)",
            [],
        ));
        Ok(Some(conn))
    }

    fn open_db_create(data_dir: &Path, workspace_id: &str) -> PortResult<Connection> {
        let path = db_path(data_dir, workspace_id);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(internal)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                drop(std::fs::set_permissions(
                    parent,
                    std::fs::Permissions::from_mode(0o700),
                ));
            }
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&path, flags).map_err(internal)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            drop(std::fs::set_permissions(
                &path,
                std::fs::Permissions::from_mode(0o600),
            ));
        }
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(internal)?;
        conn.execute_batch(SCHEMA_SQL).map_err(internal)?;
        drop(conn.execute(
            "INSERT INTO roost_fts(roost_fts, rank) VALUES ('secure-delete', 1)",
            [],
        ));
        atomic_write_json(
            &tracked_workspace_path(data_dir, workspace_id),
            &json!({ "workspaceId": workspace_id }),
        )?;
        Ok(conn)
    }

    fn secure_truncate_and_remove(path: &Path) {
        if path.exists() {
            if let Ok(conn) = Connection::open(path) {
                drop(conn.execute_batch(
                    "PRAGMA secure_delete = ON;
                     INSERT INTO roost_fts(roost_fts, rank) VALUES ('secure-delete', 1);
                     DELETE FROM roost_entries;
                     DELETE FROM roost_turn_links;
                     DELETE FROM roost_sessions;
                     PRAGMA wal_checkpoint(TRUNCATE);",
                ));
            }
            remove_file_if_present(path);
        }
        for suffix in ["-wal", "-shm"] {
            let mut side = path.as_os_str().to_os_string();
            side.push(suffix);
            remove_file_if_present(Path::new(&side));
        }
    }

    pub(super) fn drop_workspace_sync_locked(data_dir: &Path, workspace_id: &str) {
        let path = db_path(data_dir, workspace_id);
        secure_truncate_and_remove(&path);
        remove_file_if_present(&tracked_workspace_path(data_dir, workspace_id));
        remove_file_if_present(&pending_drop_path(data_dir, workspace_id));
    }

    pub(super) fn ensure_pending_drop_applied(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
    ) {
        if pending_drop_path(data_dir, workspace_id).exists() {
            let _gate = state.write_gate.lock();
            if pending_drop_path(data_dir, workspace_id).exists() {
                drop_workspace_sync_locked(data_dir, workspace_id);
            }
        }
    }

    pub(super) fn load_cursors_and_prune(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        allowed: &HashSet<String>,
        expected_epoch: u64,
    ) -> PortResult<HashMap<String, u64>> {
        let _gate = state.write_gate.lock();
        if pending_drop_path(data_dir, workspace_id).exists() {
            drop_workspace_sync_locked(data_dir, workspace_id);
            return Ok(HashMap::new());
        }
        if !state.can_write(data_dir, workspace_id, expected_epoch) {
            return Ok(HashMap::new());
        }
        let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
            return Ok(HashMap::new());
        };
        let mut stmt = conn
            .prepare("SELECT session_id, event_cursor FROM roost_sessions")
            .map_err(internal)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64))
            })
            .map_err(internal)?;
        let mut cursors = HashMap::new();
        let mut stale_ids = Vec::new();
        for row in rows {
            let (sid, cursor) = row.map_err(internal)?;
            if allowed.contains(&sid) {
                cursors.insert(sid, cursor);
            } else {
                stale_ids.push(sid);
            }
        }
        drop(stmt);
        if !stale_ids.is_empty() {
            let tx = conn.unchecked_transaction().map_err(internal)?;
            for sid in stale_ids {
                tx.execute(
                    "DELETE FROM roost_entries WHERE session_id = ?1",
                    params![sid],
                )
                .map_err(internal)?;
                tx.execute(
                    "DELETE FROM roost_turn_links WHERE session_id = ?1",
                    params![sid],
                )
                .map_err(internal)?;
                tx.execute(
                    "DELETE FROM roost_sessions WHERE session_id = ?1",
                    params![sid],
                )
                .map_err(internal)?;
            }
            tx.commit().map_err(internal)?;
            drop(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
        }
        Ok(cursors)
    }

    pub(super) fn lookup_links_for_turns(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
        turn_ids: &[String],
    ) -> PortResult<(Vec<TurnLinkRow>, Vec<TurnLinkRow>)> {
        let _gate = state.write_gate.lock();
        let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
            return Ok((Vec::new(), Vec::new()));
        };
        let mut direct = Vec::new();
        let mut primary_ids = HashSet::new();
        {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT turn_id, primary_id, message_id, is_primary
                     FROM roost_turn_links
                     WHERE session_id = ?1 AND turn_id = ?2",
                )
                .map_err(internal)?;
            for tid in turn_ids {
                let rows = stmt
                    .query_map(params![session_id, tid], |row| {
                        Ok(TurnLinkRow {
                            turn_id: row.get(0)?,
                            primary_id: row.get(1)?,
                            message_id: row.get(2)?,
                            is_primary: row.get::<_, i64>(3)? != 0,
                        })
                    })
                    .map_err(internal)?;
                for r in rows {
                    let link = r.map_err(internal)?;
                    primary_ids.insert(link.primary_id.clone());
                    direct.push(link);
                }
            }
        }
        let mut by_primary = Vec::new();
        {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT turn_id, primary_id, message_id, is_primary
                     FROM roost_turn_links
                     WHERE session_id = ?1 AND primary_id = ?2",
                )
                .map_err(internal)?;
            for pid in primary_ids {
                let rows = stmt
                    .query_map(params![session_id, pid], |row| {
                        Ok(TurnLinkRow {
                            turn_id: row.get(0)?,
                            primary_id: row.get(1)?,
                            message_id: row.get(2)?,
                            is_primary: row.get::<_, i64>(3)? != 0,
                        })
                    })
                    .map_err(internal)?;
                for r in rows {
                    by_primary.push(r.map_err(internal)?);
                }
            }
        }
        Ok((direct, by_primary))
    }

    /// Replaces the entire session index (initial load or cursor reset), fenced by workspace
    /// `epoch`, `disabled`, pending-drop marker, and per-session `start_gen`.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn replace_session_guarded(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
        event_cursor: u64,
        last_time_ms: u64,
        indexed_at_ms: u64,
        entries: &[SearchableEntry],
        links: &[TurnLinkRow],
        expected_epoch: u64,
        start_gen: u64,
    ) -> PortResult<bool> {
        let _gate = state.write_gate.lock();
        if !state.can_write(data_dir, workspace_id, expected_epoch)
            || state.is_session_deleted_since(session_id, start_gen)
        {
            return Ok(false);
        }
        let mut conn = open_db_create(data_dir, workspace_id)?;
        let tx = conn.transaction().map_err(internal)?;
        let deleted_entries = tx
            .execute(
                "DELETE FROM roost_entries WHERE session_id = ?1",
                params![session_id],
            )
            .map_err(internal)?;
        tx.execute(
            "DELETE FROM roost_turn_links WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(internal)?;
        {
            let mut ins = tx
                .prepare_cached(
                    "INSERT INTO roost_entries (session_id, message_id, source, time_ms, raw_text, folded_text)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(internal)?;
            for e in entries {
                ins.execute(params![
                    session_id,
                    e.message_id,
                    e.source,
                    e.time_ms as i64,
                    e.raw_text,
                    e.folded_text
                ])
                .map_err(internal)?;
            }
        }
        {
            let mut ins_link = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO roost_turn_links (turn_id, session_id, primary_id, message_id, is_primary)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(internal)?;
            for l in links {
                ins_link
                    .execute(params![
                        l.turn_id,
                        session_id,
                        l.primary_id,
                        l.message_id,
                        i64::from(l.is_primary)
                    ])
                    .map_err(internal)?;
            }
        }
        tx.execute(
            "INSERT INTO roost_sessions (session_id, event_cursor, last_time_ms, indexed_at_ms, turn_count)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id) DO UPDATE SET
               event_cursor = excluded.event_cursor,
               last_time_ms = excluded.last_time_ms,
               indexed_at_ms = excluded.indexed_at_ms,
               turn_count = excluded.turn_count",
            params![
                session_id,
                event_cursor as i64,
                last_time_ms as i64,
                indexed_at_ms as i64,
                entries.len() as i64
            ],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        if deleted_entries > 0 {
            drop(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
        }
        Ok(true)
    }

    /// Applies an incremental per-turn patch without touching unrelated rows in the session.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn patch_session_turns_guarded(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
        new_event_cursor: u64,
        indexed_at_ms: u64,
        remove_message_ids: &[String],
        remove_primary_ids: &[String],
        remove_turn_ids: &[String],
        upsert_entries: &[SearchableEntry],
        upsert_links: &[TurnLinkRow],
        expected_epoch: u64,
        start_gen: u64,
    ) -> PortResult<bool> {
        let _gate = state.write_gate.lock();
        if !state.can_write(data_dir, workspace_id, expected_epoch)
            || state.is_session_deleted_since(session_id, start_gen)
        {
            return Ok(false);
        }
        let mut conn = open_db_create(data_dir, workspace_id)?;
        let tx = conn.transaction().map_err(internal)?;
        let mut had_deletes = false;
        for msg_id in remove_message_ids {
            let n = tx
                .execute(
                    "DELETE FROM roost_entries WHERE session_id = ?1 AND message_id = ?2",
                    params![session_id, msg_id],
                )
                .map_err(internal)?;
            if n > 0 {
                had_deletes = true;
            }
        }
        for pid in remove_primary_ids {
            tx.execute(
                "DELETE FROM roost_turn_links WHERE session_id = ?1 AND primary_id = ?2",
                params![session_id, pid],
            )
            .map_err(internal)?;
        }
        for tid in remove_turn_ids {
            tx.execute(
                "DELETE FROM roost_turn_links WHERE session_id = ?1 AND turn_id = ?2",
                params![session_id, tid],
            )
            .map_err(internal)?;
        }
        {
            let mut ins = tx
                .prepare_cached(
                    "INSERT INTO roost_entries (session_id, message_id, source, time_ms, raw_text, folded_text)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(session_id, message_id, source) DO UPDATE SET
                       time_ms = excluded.time_ms,
                       raw_text = excluded.raw_text,
                       folded_text = excluded.folded_text",
                )
                .map_err(internal)?;
            for e in upsert_entries {
                ins.execute(params![
                    session_id,
                    e.message_id,
                    e.source,
                    e.time_ms as i64,
                    e.raw_text,
                    e.folded_text
                ])
                .map_err(internal)?;
            }
        }
        {
            let mut ins_link = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO roost_turn_links (turn_id, session_id, primary_id, message_id, is_primary)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(internal)?;
            for l in upsert_links {
                ins_link
                    .execute(params![
                        l.turn_id,
                        session_id,
                        l.primary_id,
                        l.message_id,
                        i64::from(l.is_primary)
                    ])
                    .map_err(internal)?;
            }
        }
        let max_time = upsert_entries.iter().map(|e| e.time_ms).max().unwrap_or(0) as i64;
        let count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM roost_entries WHERE session_id = ?1",
                params![session_id],
                |r| r.get(0),
            )
            .map_err(internal)?;
        tx.execute(
            "INSERT INTO roost_sessions (session_id, event_cursor, last_time_ms, indexed_at_ms, turn_count)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id) DO UPDATE SET
               event_cursor = excluded.event_cursor,
               last_time_ms = MAX(roost_sessions.last_time_ms, excluded.last_time_ms),
               indexed_at_ms = excluded.indexed_at_ms,
               turn_count = excluded.turn_count",
            params![
                session_id,
                new_event_cursor as i64,
                max_time,
                indexed_at_ms as i64,
                count
            ],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        if had_deletes {
            drop(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
        }
        Ok(true)
    }

    pub(super) fn delete_session_guarded_sync(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<()> {
        let _gate = state.write_gate.lock();
        state.mark_session_deleted(session_id);
        let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
            return Ok(());
        };
        let tx = conn.unchecked_transaction().map_err(internal)?;
        tx.execute(
            "DELETE FROM roost_entries WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(internal)?;
        tx.execute(
            "DELETE FROM roost_turn_links WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(internal)?;
        tx.execute(
            "DELETE FROM roost_sessions WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        drop(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
        Ok(())
    }

    pub(super) fn read_status_sync(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        allowed: &HashSet<String>,
    ) -> PortResult<RoostSearchStatus> {
        ensure_pending_drop_applied(state, data_dir, workspace_id);
        let live = state.progress.lock().clone();
        let total_readable = allowed.len() as u64;
        let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
            return Ok(RoostSearchStatus {
                indexed_sessions: 0,
                total_local_sessions: total_readable.saturating_sub(live.unsynced_sessions),
                total_readable_sessions: total_readable,
                unsynced_sessions: live.unsynced_sessions,
                pending_sessions: live.pending_sessions,
                covered_since: None,
                building: live.building,
            });
        };
        let mut stmt = conn
            .prepare("SELECT session_id, last_time_ms FROM roost_sessions")
            .map_err(internal)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64))
            })
            .map_err(internal)?;
        let mut indexed = 0u64;
        let mut covered_since: Option<u64> = None;
        for row in rows {
            let (sid, last_time) = row.map_err(internal)?;
            if allowed.contains(&sid) {
                indexed += 1;
                if last_time > 0 {
                    covered_since = Some(covered_since.map_or(last_time, |c| c.min(last_time)));
                }
            }
        }
        let total_local = total_readable
            .saturating_sub(live.unsynced_sessions)
            .max(indexed);
        Ok(RoostSearchStatus {
            indexed_sessions: indexed,
            total_local_sessions: total_local,
            total_readable_sessions: total_readable,
            unsynced_sessions: live.unsynced_sessions,
            pending_sessions: live.pending_sessions,
            covered_since,
            building: live.building,
        })
    }

    fn fts_phrase_quote(term: &str) -> String {
        let escaped = term.replace('"', "\"\"");
        format!("\"{escaped}\"")
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn query_sync(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        allowed: &HashSet<String>,
        query: &str,
        order: RoostSearchOrder,
        snippets_per_session: usize,
        snippet_max_chars: usize,
        now_ms: u64,
        cancel: Option<&CancellationToken>,
    ) -> PortResult<(Vec<RoostSearchGroup>, bool)> {
        ensure_pending_drop_applied(state, data_dir, workspace_id);
        let terms = split_query_terms(query);
        if terms.is_empty() || allowed.is_empty() {
            return Ok((Vec::new(), false));
        }
        let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
            return Ok((Vec::new(), false));
        };

        let mut fts_terms = Vec::new();
        let mut short_terms = Vec::new();
        for term in &terms {
            if term.chars().count() >= 3 {
                fts_terms.push(fts_phrase_quote(term));
            } else {
                short_terms.push(term.clone());
            }
        }

        let mut allowed_vec: Vec<&str> = allowed.iter().map(String::as_str).collect();
        allowed_vec.sort_unstable();
        let mut sql = String::new();
        let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();

        if !fts_terms.is_empty() {
            bind_values.push(rusqlite::types::Value::Text(fts_terms.join(" ")));
            sql.push_str(
                "SELECT e.id, e.session_id, e.message_id, e.source, e.time_ms, -bm25(roost_fts)
                 FROM roost_fts
                 JOIN roost_entries e ON e.id = roost_fts.rowid
                 WHERE roost_fts MATCH ?1",
            );
        } else {
            sql.push_str(
                "SELECT e.id, e.session_id, e.message_id, e.source, e.time_ms, 1.0
                 FROM roost_entries e
                 WHERE 1=1",
            );
        }

        for term in &short_terms {
            bind_values.push(rusqlite::types::Value::Text(term.clone()));
            let idx = bind_values.len();
            sql.push_str(&format!(" AND instr(e.folded_text, ?{idx}) > 0"));
        }

        let placeholders: Vec<String> = allowed_vec
            .iter()
            .map(|sid| {
                bind_values.push(rusqlite::types::Value::Text((*sid).to_owned()));
                format!("?{}", bind_values.len())
            })
            .collect();
        sql.push_str(&format!(
            " AND e.session_id IN ({})",
            placeholders.join(",")
        ));
        sql.push_str(" ORDER BY e.time_ms DESC");

        let mut stmt = conn.prepare(&sql).map_err(internal)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(bind_values), |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)? as u64,
                    row.get::<_, f64>(5)?,
                ))
            })
            .map_err(internal)?;

        struct CandidateHit {
            rowid: i64,
            message_id: String,
            source: &'static str,
            time: u64,
            score: f64,
        }

        let mut by_session: BTreeMap<String, (u64, u64, Vec<CandidateHit>)> = BTreeMap::new();
        for row in rows {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Ok((Vec::new(), true));
            }
            let (rowid, session_id, message_id, source_raw, time_ms, raw_bm25) =
                row.map_err(internal)?;
            let source: &'static str = match source_raw.as_str() {
                "user" => "user",
                "plan" => "plan",
                _ => "assistant",
            };
            let score = compute_score(source, time_ms, now_ms, raw_bm25);
            let slot = by_session
                .entry(session_id)
                .or_insert_with(|| (0, 0, Vec::new()));
            slot.0 = slot.0.max(time_ms);
            slot.1 += 1;
            slot.2.push(CandidateHit {
                rowid,
                message_id,
                source,
                time: time_ms,
                score,
            });
        }
        drop(stmt);

        let mut fetch_raw = conn
            .prepare_cached("SELECT raw_text FROM roost_entries WHERE id = ?1")
            .map_err(internal)?;

        let mut groups = Vec::with_capacity(by_session.len());
        for (session_id, (latest_hit_time, hit_count, mut hits)) in by_session {
            if cancel.is_some_and(CancellationToken::is_cancelled) {
                return Ok((Vec::new(), true));
            }
            match order {
                RoostSearchOrder::Recent => {
                    hits.sort_by(|a, b| {
                        b.time
                            .cmp(&a.time)
                            .then_with(|| a.message_id.cmp(&b.message_id))
                    });
                }
                RoostSearchOrder::Relevant => {
                    hits.sort_by(|a, b| {
                        b.score
                            .total_cmp(&a.score)
                            .then_with(|| b.time.cmp(&a.time))
                            .then_with(|| a.message_id.cmp(&b.message_id))
                    });
                }
            }
            hits.truncate(snippets_per_session);
            let mut wire_hits = Vec::with_capacity(hits.len());
            for hit in hits {
                let raw_text: String = fetch_raw
                    .query_row(params![hit.rowid], |r| r.get(0))
                    .map_err(internal)?;
                let snippet = build_snippet(&raw_text, &terms, snippet_max_chars);
                wire_hits.push(RoostSearchHit {
                    message_id: hit.message_id,
                    source: hit.source,
                    time: hit.time,
                    score: hit.score,
                    snippet: Some(snippet),
                });
            }
            groups.push(RoostSearchGroup {
                session_id,
                latest_hit_time,
                hit_count,
                hit_count_capped: false,
                hits: wire_hits,
            });
        }

        match order {
            RoostSearchOrder::Recent => {
                groups.sort_by(|a, b| {
                    b.latest_hit_time
                        .cmp(&a.latest_hit_time)
                        .then_with(|| a.session_id.cmp(&b.session_id))
                });
            }
            RoostSearchOrder::Relevant => {
                groups.sort_by(|a, b| {
                    let sa = a.hits.first().map_or(0.0, |h| h.score);
                    let sb = b.hits.first().map_or(0.0, |h| h.score);
                    sb.total_cmp(&sa)
                        .then_with(|| b.latest_hit_time.cmp(&a.latest_hit_time))
                        .then_with(|| a.session_id.cmp(&b.session_id))
                });
            }
        }
        Ok((groups, false))
    }
}

impl Clone for LiveProgress {
    fn clone(&self) -> Self {
        Self {
            building: self.building,
            pending_sessions: self.pending_sessions,
            unsynced_sessions: self.unsynced_sessions,
        }
    }
}

// ---------------------------------------------------------------------------
// Strict local-only Roost reading (full initial load + incremental per-turn)
// ---------------------------------------------------------------------------

#[derive(Debug)]
enum EventsStep {
    Advanced {
        new_cursor: u64,
        changed_turn_ids: Vec<String>,
    },
    CursorAheadOfStream,
    RetryLater,
}

fn parse_cursor_value(val: Option<&Value>) -> Option<u64> {
    val.and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
}

async fn read_events_since(
    roost: &RoostHandle,
    known_cursor: u64,
    stream_cursor: u64,
) -> EventsStep {
    let mut cursor = known_cursor;
    let mut changed: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    loop {
        let ev_res = roost
            .read(
                RoostQuery::Events {
                    after: cursor.to_string(),
                    limit: EVENTS_BATCH_LIMIT,
                },
                ReadMode::LocalOnly,
            )
            .await;

        let wire = match ev_res {
            Ok(w) => w,
            Err(ClientError::Rpc(RepoError::InvalidPatch(_))) if cursor > stream_cursor => {
                return EventsStep::CursorAheadOfStream;
            }
            Err(_) => return EventsStep::RetryLater,
        };
        let Ok(parsed) = json_from_wire_value(WireValue(wire)) else {
            return EventsStep::RetryLater;
        };
        let ev_val = parsed.get("data").unwrap_or(&parsed);
        let Some(events) = ev_val.get("events").and_then(Value::as_array) else {
            return EventsStep::RetryLater;
        };
        let Some(next_cursor) = parse_cursor_value(ev_val.get("next_cursor")) else {
            return EventsStep::RetryLater;
        };
        let has_more = ev_val
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let mut expected = cursor;
        for item in events {
            let Some(next_expected) = expected.checked_add(1) else {
                return EventsStep::RetryLater;
            };
            expected = next_expected;
            if parse_cursor_value(item.get("cursor")) != Some(expected) {
                return EventsStep::RetryLater;
            }
            let change = &item["change"];
            match change.get("kind").and_then(Value::as_str) {
                Some("changed") => {
                    let Some(tid) = change
                        .get("turn_id")
                        .and_then(Value::as_str)
                        .filter(|s| crate::rpc::roost_write::is_hex_bytes(s, 16))
                    else {
                        return EventsStep::RetryLater;
                    };
                    let lower = tid.to_ascii_lowercase();
                    if seen.insert(lower.clone()) {
                        changed.push(lower);
                    }
                }
                Some("rejected" | "index_changed") => {}
                _ => return EventsStep::RetryLater,
            }
        }
        if expected != next_cursor || (events.is_empty() && has_more) {
            return EventsStep::RetryLater;
        }
        cursor = next_cursor;
        if !has_more || cursor >= stream_cursor {
            break;
        }
    }

    EventsStep::Advanced {
        new_cursor: cursor,
        changed_turn_ids: changed,
    }
}

fn collect_turn_links(
    projected: &[lody_mobile_projection::roost_history::ProjectedRoostEntry],
) -> Vec<TurnLinkRow> {
    let mut links = Vec::new();
    for p in projected {
        let Some(message_id) = p
            .entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let pid = p.primary_turn_id.to_ascii_lowercase();
        links.push(TurnLinkRow {
            turn_id: pid.clone(),
            primary_id: pid.clone(),
            message_id: message_id.to_owned(),
            is_primary: true,
        });
        if let Some(state_tid) = p.latest_state_turn_id.as_deref() {
            let s = state_tid.to_ascii_lowercase();
            if !s.is_empty() && s != pid {
                links.push(TurnLinkRow {
                    turn_id: s,
                    primary_id: pid,
                    message_id: message_id.to_owned(),
                    is_primary: false,
                });
            }
        }
    }
    links
}

fn referenced_turn_ids_from_envelope(raw: &RawRoostTurn) -> Vec<String> {
    let mut out = Vec::new();
    let content = &raw.content;
    for key in [
        "primaryTurnId",
        "targetTurnId",
        "assistantTurnId",
        "userTurnId",
    ] {
        if let Some(v) = content.get(key).and_then(Value::as_str) {
            out.push(v.to_ascii_lowercase());
        }
    }
    if let Some(arr) = content.get("supersedes").and_then(Value::as_array) {
        for item in arr {
            if let Some(v) = item.as_str() {
                out.push(v.to_ascii_lowercase());
            }
        }
    }
    if let Some(env) = content.get("lodyEnvelope") {
        for key in ["target", "primaryTurnId", "assistantTurnId"] {
            if let Some(v) = env.get(key).and_then(Value::as_str) {
                out.push(v.to_ascii_lowercase());
            }
        }
        if let Some(arr) = env.get("supersedes").and_then(Value::as_array) {
            for item in arr {
                if let Some(v) = item.as_str() {
                    out.push(v.to_ascii_lowercase());
                }
            }
        }
    }
    out
}

async fn fetch_turns_strict(
    roost: &RoostHandle,
    turn_ids: &[String],
) -> Result<HashMap<String, RawRoostTurn>, ()> {
    let mut out = HashMap::with_capacity(turn_ids.len());
    for chunk in turn_ids.chunks(HEADER_BATCH_LIMIT) {
        let fetched = fetch_roost_turns_batch(roost, chunk.to_vec(), ReadMode::LocalOnly)
            .await
            .map_err(|_| ())?;
        for tid in chunk {
            let lower = tid.to_ascii_lowercase();
            let Some(raw) = fetched.get(&lower) else {
                return Err(());
            };
            out.insert(lower, raw.clone());
        }
    }
    Ok(out)
}

#[cfg(feature = "sqlite-store")]
enum SessionSyncOutcome {
    UpToDate,
    Updated,
    Unsynced,
    FailedRetry,
}

#[cfg(feature = "sqlite-store")]
#[allow(clippy::too_many_arguments)]
async fn sync_one_session_strict(
    state: &Arc<WorkspaceIndexState>,
    ns: &Namespace,
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    sid: &str,
    known_cursor: Option<u64>,
    session_time_hint: u64,
    now_ms: u64,
    expected_epoch: u64,
) -> SessionSyncOutcome {
    if sid.is_empty() {
        return SessionSyncOutcome::Unsynced;
    }
    let start_gen = state.capture_session_gen();
    let parsed_sid = SessionId(sid.to_owned());
    let roost = ns.roost(&session_roost_id(workspace_id, &parsed_sid));
    let stream_cursor = match read_roost_event_cursor(&roost).await {
        Ok(c) => c,
        Err(_) => return SessionSyncOutcome::Unsynced,
    };
    if stream_cursor == 0 {
        if known_cursor.is_some() {
            let _ = sqlite_impl::delete_session_guarded_sync(state, data_dir, &workspace_id.0, sid);
        }
        return SessionSyncOutcome::Unsynced;
    }
    if known_cursor == Some(stream_cursor) {
        return SessionSyncOutcome::UpToDate;
    }

    // Incremental path when we already have an indexed cursor <= stream_cursor.
    if let Some(prev_cursor) = known_cursor.filter(|&c| c > 0 && c < stream_cursor) {
        match read_events_since(&roost, prev_cursor, stream_cursor).await {
            EventsStep::RetryLater => return SessionSyncOutcome::FailedRetry,
            EventsStep::CursorAheadOfStream => {
                // Fall through to strict full local rebuild below.
            }
            EventsStep::Advanced {
                new_cursor,
                changed_turn_ids,
            } => {
                if changed_turn_ids.is_empty() {
                    let st = Arc::clone(state);
                    let dir = data_dir.to_owned();
                    let ws = workspace_id.0.clone();
                    let s = sid.to_owned();
                    return match tokio::task::spawn_blocking(move || {
                        sqlite_impl::patch_session_turns_guarded(
                            &st,
                            &dir,
                            &ws,
                            &s,
                            new_cursor,
                            now_ms,
                            &[],
                            &[],
                            &[],
                            &[],
                            &[],
                            expected_epoch,
                            start_gen,
                        )
                    })
                    .await
                    {
                        Ok(Ok(true)) => SessionSyncOutcome::Updated,
                        Ok(Ok(false)) => SessionSyncOutcome::UpToDate,
                        _ => SessionSyncOutcome::FailedRetry,
                    };
                }

                // Step 1: fetch changed turns strictly (abort on any missing turn or error).
                let Ok(mut fetched) = fetch_turns_strict(&roost, &changed_turn_ids).await else {
                    return SessionSyncOutcome::FailedRetry;
                };

                // Step 2: expand to any linked primaries & referenced targets (edits/state/supersession).
                let mut ref_ids: HashSet<String> = changed_turn_ids.iter().cloned().collect();
                for raw in fetched.values() {
                    for r in referenced_turn_ids_from_envelope(raw) {
                        if crate::rpc::roost_write::is_hex_bytes(&r, 16) {
                            ref_ids.insert(r);
                        }
                    }
                }
                let ref_vec: Vec<String> = ref_ids.iter().cloned().collect();
                let (direct_links, primary_links) = {
                    let st = Arc::clone(state);
                    let dir = data_dir.to_owned();
                    let ws = workspace_id.0.clone();
                    let s = sid.to_owned();
                    match tokio::task::spawn_blocking(move || {
                        sqlite_impl::lookup_links_for_turns(&st, &dir, &ws, &s, &ref_vec)
                    })
                    .await
                    {
                        Ok(Ok(pair)) => pair,
                        _ => return SessionSyncOutcome::FailedRetry,
                    }
                };

                let mut remove_message_ids: HashSet<String> = HashSet::new();
                let mut remove_primary_ids: HashSet<String> = HashSet::new();
                let mut remove_turn_ids: HashSet<String> =
                    changed_turn_ids.iter().cloned().collect();
                let mut extra_fetch: Vec<String> = Vec::new();
                for link in direct_links.into_iter().chain(primary_links) {
                    remove_message_ids.insert(link.message_id);
                    remove_primary_ids.insert(link.primary_id);
                    remove_turn_ids.insert(link.turn_id.clone());
                    if !fetched.contains_key(&link.turn_id) {
                        extra_fetch.push(link.turn_id);
                    }
                }
                if !extra_fetch.is_empty() {
                    extra_fetch.sort();
                    extra_fetch.dedup();
                    let Ok(extra) = fetch_turns_strict(&roost, &extra_fetch).await else {
                        return SessionSyncOutcome::FailedRetry;
                    };
                    fetched.extend(extra);
                }

                // Step 3: strictly check suppression (no unwrap_or_default!).
                let all_ids: Vec<String> = fetched.keys().cloned().collect();
                let Ok(suppressed) = next_suppressed(&roost, &all_ids).await else {
                    return SessionSyncOutcome::FailedRetry;
                };

                let mut raw_turns: Vec<RawRoostTurn> = fetched.into_values().collect();
                raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
                let opts = RoostProjectionOptions {
                    encrypted: false,
                    local_owner_hex: None,
                    suppressed_turn_ids: suppressed,
                    authoritative_primary_by_business_id: None,
                };
                let (projected, superseded_ids) =
                    reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
                for sup in superseded_ids {
                    remove_turn_ids.insert(sup.to_ascii_lowercase());
                }

                let mut entries = Vec::new();
                for p in &projected {
                    entries.extend(extract_searchable_entries(&p.entry));
                }
                let links = collect_turn_links(&projected);
                let rm_msgs: Vec<String> = remove_message_ids.into_iter().collect();
                let rm_prims: Vec<String> = remove_primary_ids.into_iter().collect();
                let rm_turns: Vec<String> = remove_turn_ids.into_iter().collect();

                let st = Arc::clone(state);
                let dir = data_dir.to_owned();
                let ws = workspace_id.0.clone();
                let s = sid.to_owned();
                return match tokio::task::spawn_blocking(move || {
                    sqlite_impl::patch_session_turns_guarded(
                        &st,
                        &dir,
                        &ws,
                        &s,
                        new_cursor,
                        now_ms,
                        &rm_msgs,
                        &rm_prims,
                        &rm_turns,
                        &entries,
                        &links,
                        expected_epoch,
                        start_gen,
                    )
                })
                .await
                {
                    Ok(Ok(true)) => SessionSyncOutcome::Updated,
                    Ok(Ok(false)) => SessionSyncOutcome::UpToDate,
                    _ => SessionSyncOutcome::FailedRetry,
                };
            }
        }
    }

    // Strict full local load (initial index or cursor-ahead reset).
    let mut turn_ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut before: Option<String> = None;

    while turn_ids.len() < MAX_LOCAL_HEADERS_PER_SESSION {
        let snap = match roost
            .read(
                RoostQuery::Headers {
                    before: before.clone(),
                    after: None,
                    limit: HEADER_BATCH_LIMIT,
                },
                ReadMode::LocalOnly,
            )
            .await
        {
            Ok(s) => s,
            Err(_) => return SessionSyncOutcome::FailedRetry,
        };
        let Ok(parsed) = json_from_wire_value(WireValue(snap)) else {
            return SessionSyncOutcome::FailedRetry;
        };
        let root = parsed.get("data").unwrap_or(&parsed);
        let Some(headers) = root.get("headers").and_then(Value::as_array) else {
            return SessionSyncOutcome::FailedRetry;
        };
        if headers.is_empty() {
            break;
        }
        let mut last_tid: Option<String> = None;
        let mut added = 0usize;
        for h in headers {
            let Some(raw_tid) = h
                .pointer("/header/turn_id")
                .or_else(|| h.get("turn_id"))
                .and_then(Value::as_str)
            else {
                return SessionSyncOutcome::FailedRetry;
            };
            let tid = raw_tid.to_ascii_lowercase();
            last_tid = Some(tid.clone());
            if seen.insert(tid.clone()) {
                turn_ids.push(tid);
                added += 1;
            }
        }
        let has_more = root
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(headers.len() >= HEADER_BATCH_LIMIT);
        if !has_more || added == 0 {
            break;
        }
        before = last_tid;
    }

    if turn_ids.is_empty() {
        return SessionSyncOutcome::Unsynced;
    }

    let Ok(suppressed) = next_suppressed(&roost, &turn_ids).await else {
        return SessionSyncOutcome::FailedRetry;
    };
    let Ok(fetched_map) = fetch_turns_strict(&roost, &turn_ids).await else {
        return SessionSyncOutcome::FailedRetry;
    };

    let mut raw_turns: Vec<RawRoostTurn> = fetched_map.into_values().collect();
    raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    let opts = RoostProjectionOptions {
        encrypted: false,
        local_owner_hex: None,
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: None,
    };
    let (projected, _) = reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
    let mut entries = Vec::new();
    for p in &projected {
        entries.extend(extract_searchable_entries(&p.entry));
    }
    let links = collect_turn_links(&projected);
    let last_time = entries
        .iter()
        .map(|e| e.time_ms)
        .max()
        .unwrap_or(session_time_hint);

    let st = Arc::clone(state);
    let dir = data_dir.to_owned();
    let ws = workspace_id.0.clone();
    let s = sid.to_owned();
    match tokio::task::spawn_blocking(move || {
        sqlite_impl::replace_session_guarded(
            &st,
            &dir,
            &ws,
            &s,
            stream_cursor,
            last_time,
            now_ms,
            &entries,
            &links,
            expected_epoch,
            start_gen,
        )
    })
    .await
    {
        Ok(Ok(true)) => SessionSyncOutcome::Updated,
        Ok(Ok(false)) => SessionSyncOutcome::UpToDate,
        _ => SessionSyncOutcome::FailedRetry,
    }
}

#[cfg(feature = "sqlite-store")]
async fn run_background_worker(
    state: Arc<WorkspaceIndexState>,
    data_dir: PathBuf,
    workspace_id: String,
    cancel: CancellationToken,
) {
    let mut idle_polls = 0u32;
    let ws = WorkspaceId(workspace_id.clone());

    loop {
        if cancel.is_cancelled() {
            break;
        }
        let expected_epoch = state.current_epoch();
        if !state.can_write(&data_dir, &workspace_id, expected_epoch) {
            break;
        }

        let snap = state.snapshot.lock().take();
        let Some(snap) = snap else {
            idle_polls += 1;
            if idle_polls >= WORKER_IDLE_EXIT_POLLS {
                break;
            }
            tokio::select! {
                () = cancel.cancelled() => break,
                () = state.wake.notified() => {
                    idle_polls = 0;
                    continue;
                }
                () = tokio::time::sleep(std::time::Duration::from_millis(WORKER_IDLE_POLL_MS)) => {
                    break;
                }
            }
        };
        idle_polls = 0;

        let known_cursors = {
            let st = Arc::clone(&state);
            let dir = data_dir.clone();
            let ws_name = workspace_id.clone();
            let allowed = snap.allowed.clone();
            match tokio::task::spawn_blocking(move || {
                sqlite_impl::load_cursors_and_prune(&st, &dir, &ws_name, &allowed, expected_epoch)
            })
            .await
            {
                Ok(Ok(c)) => c,
                _ => HashMap::new(),
            }
        };

        // Order newest Sessions first per Spec.
        let mut ordered_ids: Vec<String> = snap.allowed.iter().cloned().collect();
        ordered_ids.sort_by(|a, b| {
            snap.session_times
                .get(b)
                .copied()
                .unwrap_or(0)
                .cmp(&snap.session_times.get(a).copied().unwrap_or(0))
                .then_with(|| a.cmp(b))
        });

        let total = ordered_ids.len() as u64;
        {
            let mut p = state.progress.lock();
            p.building = true;
            p.pending_sessions = total;
        }

        let started = std::time::Instant::now();
        let mut updated = 0u64;
        let mut unsynced = 0u64;
        let mut retry_needed = 0u64;
        let mut remaining = total;

        for sid in &ordered_ids {
            if cancel.is_cancelled() || !state.can_write(&data_dir, &workspace_id, expected_epoch) {
                break;
            }
            let outcome = sync_one_session_strict(
                &state,
                &snap.ns,
                &data_dir,
                &ws,
                sid,
                known_cursors.get(sid).copied(),
                snap.session_times.get(sid).copied().unwrap_or(0),
                snap.now_ms,
                expected_epoch,
            )
            .await;
            remaining = remaining.saturating_sub(1);
            match outcome {
                SessionSyncOutcome::UpToDate => {}
                SessionSyncOutcome::Updated => updated += 1,
                SessionSyncOutcome::Unsynced => unsynced += 1,
                SessionSyncOutcome::FailedRetry => retry_needed += 1,
            }
            let mut p = state.progress.lock();
            p.pending_sessions = remaining + retry_needed;
            p.unsynced_sessions = unsynced;
        }

        {
            let mut p = state.progress.lock();
            p.building = false;
            p.pending_sessions = retry_needed;
            p.unsynced_sessions = unsynced;
        }

        if updated > 0 || retry_needed > 0 {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id,
                updated_sessions = updated,
                unsynced_sessions = unsynced,
                pending_retries = retry_needed,
                duration_ms = started.elapsed().as_millis() as u64,
                "roost background search index pass finished"
            );
        }

        if state.snapshot.lock().is_none() {
            tokio::select! {
                () = cancel.cancelled() => break,
                () = state.wake.notified() => continue,
                () = tokio::time::sleep(std::time::Duration::from_millis(WORKER_IDLE_POLL_MS)) => {
                    if retry_needed > 0 && !cancel.is_cancelled() {
                        *state.snapshot.lock() = Some(snap);
                        continue;
                    }
                    break;
                }
            }
        }
    }

    let mut p = state.progress.lock();
    p.building = false;
}

// ---------------------------------------------------------------------------
// Public module entrypoints
// ---------------------------------------------------------------------------

#[cfg(feature = "sqlite-store")]
pub(super) async fn kick_background_sync_and_read_status(
    ns: &Namespace,
    data_dir: &Path,
    workspace_id: &str,
    allowed: &HashSet<String>,
    session_times: &HashMap<String, u64>,
    now_ms: u64,
) -> PortResult<RoostSearchStatus> {
    let state = workspace_state(data_dir, workspace_id);
    sqlite_impl::ensure_pending_drop_applied(&state, data_dir, workspace_id);

    if !search_enabled_on_disk(data_dir) {
        let count = allowed.len() as u64;
        return Ok(RoostSearchStatus {
            total_readable_sessions: count,
            unsynced_sessions: count,
            ..Default::default()
        });
    }

    // Re-enable only when search setting is enabled and no pending drop exists.
    state.disabled.store(false, Ordering::Release);
    *state.snapshot.lock() = Some(SyncSnapshot {
        ns: ns.clone(),
        allowed: allowed.clone(),
        session_times: session_times.clone(),
        now_ms,
    });

    {
        let mut worker = state.worker.lock().await;
        let alive = worker.as_ref().is_some_and(|w| !w.join.is_finished());
        if !alive {
            let cancel = CancellationToken::new();
            let st = Arc::clone(&state);
            let dir = data_dir.to_owned();
            let ws = workspace_id.to_owned();
            let c = cancel.clone();
            let join = tokio::spawn(run_background_worker(st, dir, ws, c));
            *worker = Some(WorkerHandle { cancel, join });
        }
    }
    state.wake.notify_one();

    let st = Arc::clone(&state);
    let dir = data_dir.to_owned();
    let ws = workspace_id.to_owned();
    let allowed_clone = allowed.clone();
    tokio::task::spawn_blocking(move || {
        sqlite_impl::read_status_sync(&st, &dir, &ws, &allowed_clone)
    })
    .await
    .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
}

#[cfg(feature = "sqlite-store")]
#[allow(clippy::too_many_arguments)]
pub(super) async fn query_roost_search(
    data_dir: &Path,
    workspace_id: &str,
    allowed: &HashSet<String>,
    query: &str,
    order: RoostSearchOrder,
    snippets_per_session: usize,
    snippet_max_chars: usize,
    now_ms: u64,
    cancel: Option<CancellationToken>,
) -> PortResult<(Vec<RoostSearchGroup>, bool)> {
    let state = workspace_state(data_dir, workspace_id);
    let dir = data_dir.to_owned();
    let ws = workspace_id.to_owned();
    let allowed_clone = allowed.clone();
    let q = query.to_owned();
    tokio::task::spawn_blocking(move || {
        sqlite_impl::query_sync(
            &state,
            &dir,
            &ws,
            &allowed_clone,
            &q,
            order,
            snippets_per_session,
            snippet_max_chars,
            now_ms,
            cancel.as_ref(),
        )
    })
    .await
    .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
}

/// Cancels any background indexing worker for `workspace_id` without deleting its DB
/// (used on ordinary workspace detach so cold restart preserves the index).
pub(crate) fn stop_workspace_worker(data_dir: &Path, workspace_id: &str) {
    let state = workspace_state(data_dir, workspace_id);
    state.epoch.fetch_add(1, Ordering::AcqRel);
    *state.snapshot.lock() = None;
    if let Ok(mut worker) = state.worker.try_lock()
        && let Some(handle) = worker.take()
    {
        handle.cancel.cancel();
    }
    state.progress.lock().building = false;
}

/// Cancels and awaits the background worker, persists a pending drop marker, and wipes the
/// workspace's SQLite DB + WAL/SHM files. Safe against concurrent in-flight writes.
#[cfg(feature = "sqlite-store")]
pub(crate) async fn stop_and_drop_roost_search_workspace(data_dir: &Path, workspace_id: &str) {
    let state = workspace_state(data_dir, workspace_id);
    state.disabled.store(true, Ordering::Release);
    state.epoch.fetch_add(1, Ordering::AcqRel);
    *state.snapshot.lock() = None;
    persist_pending_roost_drop(data_dir, workspace_id);

    let handle = state.worker.lock().await.take();
    if let Some(h) = handle {
        h.cancel.cancel();
        drop(h.join.await);
    }

    let st = Arc::clone(&state);
    let dir = data_dir.to_owned();
    let ws = workspace_id.to_owned();
    drop(
        tokio::task::spawn_blocking(move || {
            let _gate = st.write_gate.lock();
            sqlite_impl::drop_workspace_sync_locked(&dir, &ws);
            st.progress.lock().building = false;
            st.progress.lock().pending_sessions = 0;
        })
        .await,
    );
}

#[cfg(feature = "sqlite-store")]
pub(super) async fn stop_and_drop_all_roost_search(data_dir: &Path, extra_ws_ids: &[String]) {
    let mut ids: HashSet<String> = list_tracked_roost_search_workspaces(data_dir)
        .into_iter()
        .collect();
    for ws in all_workspace_keys_for_dir(data_dir) {
        ids.insert(ws);
    }
    for ws in extra_ws_ids {
        ids.insert(ws.clone());
    }
    for ws in &ids {
        persist_pending_roost_drop(data_dir, ws);
    }
    for ws in ids {
        stop_and_drop_roost_search_workspace(data_dir, &ws).await;
    }
}

#[cfg(feature = "sqlite-store")]
pub(super) fn delete_roost_search_session(
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<()> {
    let state = workspace_state(data_dir, workspace_id);
    sqlite_impl::delete_session_guarded_sync(&state, data_dir, workspace_id, session_id)
}

#[cfg(feature = "sqlite-store")]
pub(super) fn sweep_pending_roost_drops(data_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(data_dir.join(PENDING_ROOST_DROPS_DIR)) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(s) = name.to_str() else {
            continue;
        };
        let Some(hex_part) = s.strip_suffix(".json") else {
            continue;
        };
        if let Ok(bytes) = hex::decode(hex_part)
            && let Ok(ws) = String::from_utf8(bytes)
            && !ws.is_empty()
        {
            let state = workspace_state(data_dir, &ws);
            let _gate = state.write_gate.lock();
            sqlite_impl::drop_workspace_sync_locked(data_dir, &ws);
        }
    }
}

#[cfg(not(feature = "sqlite-store"))]
pub(super) async fn kick_background_sync_and_read_status(
    _ns: &Namespace,
    _data_dir: &Path,
    _workspace_id: &str,
    allowed: &HashSet<String>,
    _session_times: &HashMap<String, u64>,
    _now_ms: u64,
) -> PortResult<RoostSearchStatus> {
    let count = allowed.len() as u64;
    Ok(RoostSearchStatus {
        total_readable_sessions: count,
        unsynced_sessions: count,
        ..Default::default()
    })
}

#[cfg(not(feature = "sqlite-store"))]
#[allow(clippy::too_many_arguments)]
pub(super) async fn query_roost_search(
    _data_dir: &Path,
    _workspace_id: &str,
    _allowed: &HashSet<String>,
    _query: &str,
    _order: RoostSearchOrder,
    _snippets_per_session: usize,
    _snippet_max_chars: usize,
    _now_ms: u64,
    _cancel: Option<CancellationToken>,
) -> PortResult<(Vec<RoostSearchGroup>, bool)> {
    Ok((Vec::new(), false))
}

#[cfg(not(feature = "sqlite-store"))]
pub(crate) async fn stop_and_drop_roost_search_workspace(_data_dir: &Path, _workspace_id: &str) {}

#[cfg(not(feature = "sqlite-store"))]
pub(super) async fn stop_and_drop_all_roost_search(_data_dir: &Path, _extra_ws_ids: &[String]) {}

#[cfg(not(feature = "sqlite-store"))]
pub(super) fn delete_roost_search_session(
    _data_dir: &Path,
    _workspace_id: &str,
    _session_id: &str,
) -> PortResult<()> {
    Ok(())
}

#[cfg(not(feature = "sqlite-store"))]
pub(super) fn sweep_pending_roost_drops(_data_dir: &Path) {}

// ---------------------------------------------------------------------------
// Tests & release-mode benchmark
// ---------------------------------------------------------------------------

#[cfg(all(test, feature = "sqlite-store"))]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lody-roost-search-test-{name}-{}",
            crate::util::random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    fn make_entry(id: &str, role: &str, ts: &str, items: Value) -> SearchableEntry {
        let entry = json!({ "id": id, "role": role, "timestamp": ts, "items": items });
        extract_searchable_entries(&entry)
            .into_iter()
            .next()
            .expect("entry extracted")
    }

    #[test]
    fn c1_extracts_only_user_assistant_and_plans_and_skips_tools_and_reasoning() {
        let assistant = json!({
            "id": "a1",
            "role": "assistant",
            "timestamp": "2026-12-01T00:01:00Z",
            "items": [
                { "type": "reasoning", "text": "secret reasoning token" },
                { "type": "tool_call", "title": "tool title", "rawInput": { "x": "tool input" }, "rawOutput": "tool output" },
                { "type": "text", "text": "visible reply beta" },
                { "type": "proposed_plan", "markdown": "ship gamma" }
            ]
        });
        let extracted = extract_searchable_entries(&assistant);
        assert_eq!(extracted.len(), 2);
        assert!(
            extracted
                .iter()
                .any(|e| e.source == "plan" && e.raw_text.contains("gamma"))
        );
        assert!(
            extracted
                .iter()
                .any(|e| e.source == "assistant" && e.raw_text.contains("beta"))
        );
        for e in &extracted {
            assert!(!e.raw_text.contains("secret reasoning"));
            assert!(!e.raw_text.contains("tool title"));
        }
    }

    #[test]
    fn matches_single_cjk_trad_simp_case_nfkc_and_identifiers_with_utf16_highlights() {
        let dir = temp_dir("matching");
        let ws = "ws-plain-1";
        let state = workspace_state(&dir, ws);
        let epoch = state.current_epoch();
        let allowed = HashSet::from(["s1".to_owned()]);
        let entries = vec![
            make_entry(
                "m1",
                "user",
                "2026-12-01T00:00:00Z",
                json!([{ "type": "text", "text": "🚀 请检查 whenVisible 和 room_expiry 的對話搜尋邏輯" }]),
            ),
            make_entry(
                "m2",
                "assistant",
                "2026-12-01T00:01:00Z",
                json!([{ "type": "text", "text": "ＷｉｄｅＡＳＣＩＩ identifier ok" }]),
            ),
        ];
        assert!(
            sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                "s1",
                10,
                1_764_547_260_000,
                1_764_547_260_000,
                &entries,
                &[],
                epoch,
                0,
            )
            .expect("upsert")
        );

        let (groups, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "搜",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("single cjk");
        assert_eq!(groups.len(), 1);
        let snip = groups[0].hits[0].snippet.as_ref().expect("snippet");
        let [start, end] = snip.highlights[0];
        let u16_slice: Vec<u16> = snip
            .text
            .encode_utf16()
            .skip(start as usize)
            .take((end - start) as usize)
            .collect();
        assert_eq!(String::from_utf16(&u16_slice).expect("utf16"), "搜");

        let (trad, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "对话搜寻逻辑",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("simp->trad");
        assert_eq!(trad.len(), 1);

        let (ident, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "visible",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("partial ident");
        assert_eq!(ident.len(), 1);

        let (nfkc, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "wideascii",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("nfkc");
        assert_eq!(nfkc.len(), 1);

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn late_writes_cannot_resurrect_dropped_workspace_or_deleted_session() {
        let dir = temp_dir("no-resurrect");
        let ws = "ws-race";
        let state = workspace_state(&dir, ws);
        let stale_epoch = state.current_epoch();
        let start_gen = state.capture_session_gen();

        // Seed one session and verify it is searchable.
        let e1 = vec![make_entry(
            "m1",
            "user",
            "2026-12-01T00:00:00Z",
            json!([{ "type": "text", "text": "zombie token" }]),
        )];
        assert!(
            sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                "s1",
                1,
                1000,
                1000,
                &e1,
                &[],
                stale_epoch,
                start_gen
            )
            .expect("seed")
        );

        // Delete session s1; a late write captured with `start_gen` MUST be rejected.
        sqlite_impl::delete_session_guarded_sync(&state, &dir, ws, "s1").expect("delete s1");
        assert!(
            !sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                "s1",
                2,
                2000,
                2000,
                &e1,
                &[],
                stale_epoch,
                start_gen
            )
            .expect("late session write ignored")
        );
        let allowed = HashSet::from(["s1".to_owned()]);
        let (hits, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "zombie",
            RoostSearchOrder::Recent,
            2,
            160,
            2000,
            None,
        )
        .expect("query after delete");
        assert!(hits.is_empty());

        // Drop workspace; a late write captured with `stale_epoch` MUST NOT recreate the DB file.
        stop_and_drop_roost_search_workspace(&dir, ws).await;
        assert!(!db_path(&dir, ws).exists());
        assert!(
            !sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                "s2",
                3,
                3000,
                3000,
                &e1,
                &[],
                stale_epoch,
                state.capture_session_gen(),
            )
            .expect("late workspace write ignored")
        );
        assert!(!db_path(&dir, ws).exists());

        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn incremental_patch_updates_and_removes_edited_or_recalled_turn_only() {
        let dir = temp_dir("incremental");
        let ws = "ws-inc";
        let state = workspace_state(&dir, ws);
        let epoch = state.current_epoch();
        let allowed = HashSet::from(["s1".to_owned()]);

        let m1 = make_entry(
            "m1",
            "user",
            "2026-12-01T00:00:00Z",
            json!([{ "type": "text", "text": "untouched alpha message" }]),
        );
        let m2 = make_entry(
            "m2",
            "assistant",
            "2026-12-01T00:01:00Z",
            json!([{ "type": "text", "text": "old beta phrase" }]),
        );
        let links = vec![
            TurnLinkRow {
                turn_id: "01".repeat(16),
                primary_id: "01".repeat(16),
                message_id: "m1".to_owned(),
                is_primary: true,
            },
            TurnLinkRow {
                turn_id: "02".repeat(16),
                primary_id: "02".repeat(16),
                message_id: "m2".to_owned(),
                is_primary: true,
            },
        ];
        sqlite_impl::replace_session_guarded(
            &state,
            &dir,
            ws,
            "s1",
            2,
            2000,
            2000,
            &[m1, m2],
            &links,
            epoch,
            0,
        )
        .expect("initial");

        // Edit m2 only; m1 must stay untouched and "old beta phrase" must disappear.
        let m2_new = make_entry(
            "m2",
            "assistant",
            "2026-12-01T00:02:00Z",
            json!([{ "type": "text", "text": "edited gamma phrase" }]),
        );
        sqlite_impl::patch_session_turns_guarded(
            &state,
            &dir,
            ws,
            "s1",
            3,
            3000,
            &["m2".to_owned()],
            &["02".repeat(16)],
            &["02".repeat(16)],
            &[m2_new],
            &[TurnLinkRow {
                turn_id: "02".repeat(16),
                primary_id: "02".repeat(16),
                message_id: "m2".to_owned(),
                is_primary: true,
            }],
            epoch,
            0,
        )
        .expect("patch edit");

        assert!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "old beta",
                RoostSearchOrder::Recent,
                2,
                160,
                3000,
                None
            )
            .expect("old gone")
            .0
            .is_empty()
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "edited gamma",
                RoostSearchOrder::Recent,
                2,
                160,
                3000,
                None
            )
            .expect("new present")
            .0
            .len(),
            1
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "untouched alpha",
                RoostSearchOrder::Recent,
                2,
                160,
                3000,
                None
            )
            .expect("m1 untouched")
            .0
            .len(),
            1
        );

        // Recall/suppress m2 -> remove old text without adding anything back.
        sqlite_impl::patch_session_turns_guarded(
            &state,
            &dir,
            ws,
            "s1",
            4,
            4000,
            &["m2".to_owned()],
            &["02".repeat(16)],
            &["02".repeat(16)],
            &[],
            &[],
            epoch,
            0,
        )
        .expect("patch recall");
        assert!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "edited gamma",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None
            )
            .expect("recalled gone")
            .0
            .is_empty()
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                ws,
                &allowed,
                "untouched alpha",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None
            )
            .expect("m1 still there")
            .0
            .len(),
            1
        );

        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn real_repo_client_roost_room_incremental_recall_and_partial_failure() {
        use base64::Engine as _;
        use base64::engine::general_purpose::STANDARD;
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RepoError, RpcResult, ServerMessage, TxId,
            decode_json_body, encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, NamespaceConfig, RepoClient};
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, duplex};

        struct FakeState {
            turns: Vec<(String, Value)>,
            suppressed_turn_ids: HashSet<String>,
            fail_turns: bool,
            fail_suppression: bool,
        }

        let make_turn = |tid: &str, msg_id: &str, role: &str, text: &str, ts: &str| {
            let content = json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": msg_id,
                    "segmentId": "primary"
                },
                "content": {
                    "id": msg_id,
                    "role": role,
                    "timestamp": ts,
                    "finished": true,
                    "items": [{ "type": "text", "text": text }]
                }
            });
            (tid.to_owned(), content)
        };

        let t1 = "00000000000000000000000000000001";
        let t2 = "00000000000000000000000000000002";
        let t3 = "00000000000000000000000000000003";
        let t4 = "00000000000000000000000000000004";

        let fake = Arc::new(Mutex::new(FakeState {
            turns: vec![
                make_turn(
                    t1,
                    "m1",
                    "user",
                    "initial alpha query",
                    "2026-12-01T00:00:00Z",
                ),
                make_turn(
                    t2,
                    "m2",
                    "assistant",
                    "recalled beta reply",
                    "2026-12-01T00:01:00Z",
                ),
            ],
            suppressed_turn_ids: HashSet::new(),
            fail_turns: false,
            fail_suppression: false,
        }));
        let srv_state = Arc::clone(&fake);
        let (client_io, server_io) = duplex(512 * 1024);

        let srv_task = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut payload = vec![0u8; len];
                if reader.read_exact(&mut payload).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&payload) else {
                    continue;
                };
                let msg = match env.request {
                    ClientRequest::RoostRead { query, .. } => {
                        let st = srv_state.lock();
                        match query {
                            RoostQuery::Changes => Ok(RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({
                                    "data": { "cursor": st.turns.len().to_string() }
                                }))
                                .expect("changes"),
                            }),
                            RoostQuery::Headers { limit, .. } => {
                                let headers: Vec<Value> = st
                                    .turns
                                    .iter()
                                    .rev()
                                    .take(limit)
                                    .map(|(tid, _)| json!({ "header": { "turn_id": tid } }))
                                    .collect();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": { "headers": headers, "has_more": false }
                                    }))
                                    .expect("headers"),
                                })
                            }
                            RoostQuery::Events { after, limit } => {
                                let start = after.parse::<usize>().unwrap_or(0);
                                let slice: Vec<Value> = st
                                    .turns
                                    .iter()
                                    .enumerate()
                                    .skip(start)
                                    .take(limit)
                                    .map(|(idx, (tid, _))| {
                                        json!({
                                            "cursor": (idx + 1).to_string(),
                                            "change": { "kind": "changed", "turn_id": tid }
                                        })
                                    })
                                    .collect();
                                let next = start + slice.len();
                                let has_more = next < st.turns.len();
                                Ok(RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({
                                        "data": {
                                            "events": slice,
                                            "next_cursor": next.to_string(),
                                            "has_more": has_more
                                        }
                                    }))
                                    .expect("events"),
                                })
                            }
                            RoostQuery::Turns { turn_ids } => {
                                if st.fail_turns {
                                    Err(RepoError::Storage("injected turn failure".to_owned()))
                                } else {
                                    let mut seen = HashSet::new();
                                    let rows: Vec<Value> = st
                                        .turns
                                        .iter()
                                        .rev()
                                        .filter(|(tid, _)| {
                                            turn_ids.contains(tid) && seen.insert(tid.clone())
                                        })
                                        .map(|(tid, content)| {
                                            json!({
                                                "status": "found",
                                                "turn": {
                                                    "turn_id": tid,
                                                    "owner": "aa".repeat(16),
                                                    "parents": [],
                                                    "next_seq": 1,
                                                    "sealed": false,
                                                    "body_verified": false,
                                                    "hash_verified": false,
                                                    "content": content,
                                                }
                                            })
                                        })
                                        .collect();
                                    Ok(RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "turns": rows }
                                        }))
                                        .expect("turns"),
                                    })
                                }
                            }
                            RoostQuery::IndexRead { keys } => {
                                if st.fail_suppression {
                                    Err(RepoError::Storage(
                                        "injected suppression failure".to_owned(),
                                    ))
                                } else {
                                    let values_b64: Vec<Option<String>> = keys
                                        .iter()
                                        .map(|k| {
                                            let raw_key =
                                                STANDARD.decode(&k.key_b64).unwrap_or_default();
                                            let key_str = String::from_utf8_lossy(&raw_key);
                                            if st
                                                .suppressed_turn_ids
                                                .iter()
                                                .any(|tid| key_str.contains(tid.as_str()))
                                            {
                                                Some(STANDARD.encode(b"true"))
                                            } else {
                                                None
                                            }
                                        })
                                        .collect();
                                    Ok(RpcResult::DocSnapshot {
                                        tx_id: TxId(1),
                                        room_tx_id: TxId(1),
                                        value: serde_json::from_value(json!({
                                            "data": { "values_b64": values_b64 }
                                        }))
                                        .expect("index_read"),
                                    })
                                }
                            }
                            _ => Ok(RpcResult::Ack {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                receiving_held: false,
                            }),
                        }
                    }
                    _ => Ok(RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    }),
                };
                let wire = match msg {
                    Ok(data) => ServerMessage::Ok {
                        req_id: env.req_id,
                        data,
                    },
                    Err(error) => ServerMessage::Err {
                        req_id: env.req_id,
                        error,
                    },
                };
                if let Ok(frame) = encode_length_prefixed(&wire) {
                    drop(writer.write_all(&frame).await);
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let dir = temp_dir("real-roost");
        let ws = WorkspaceId("ws-real".to_owned());
        let sid = "s-real";
        let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
        let state = workspace_state(&dir, &ws.0);
        let epoch = state.current_epoch();
        let allowed = HashSet::from([sid.to_owned()]);

        // 1. Initial full sync indexes t1 & t2 at cursor 2.
        assert!(matches!(
            sync_one_session_strict(&state, &ns, &dir, &ws, sid, None, 1000, 1000, epoch).await,
            SessionSyncOutcome::Updated
        ));
        let cursors = sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
            .expect("cursors");
        assert_eq!(cursors.get(sid).copied(), Some(2));
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "recalled beta",
                RoostSearchOrder::Recent,
                2,
                160,
                1000,
                None
            )
            .expect("beta")
            .0
            .len(),
            1
        );

        // 2. Append t3 -> incremental update advances cursor to 3 without disturbing t1.
        fake.lock().turns.push(make_turn(
            t3,
            "m3",
            "user",
            "incremental delta gamma",
            "2026-12-01T00:02:00Z",
        ));
        assert!(matches!(
            sync_one_session_strict(&state, &ns, &dir, &ws, sid, Some(2), 2000, 2000, epoch).await,
            SessionSyncOutcome::Updated
        ));
        assert_eq!(
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors")
                .get(sid)
                .copied(),
            Some(3)
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "incremental delta",
                RoostSearchOrder::Recent,
                2,
                160,
                2000,
                None
            )
            .expect("gamma")
            .0
            .len(),
            1
        );

        // 3. Append t4 with injected turn fetch failure -> cursor MUST stay at 3!
        {
            let mut st = fake.lock();
            st.turns.push(make_turn(
                t4,
                "m4",
                "assistant",
                "recovered epsilon reply",
                "2026-12-01T00:03:00Z",
            ));
            st.fail_turns = true;
        }
        assert!(matches!(
            sync_one_session_strict(&state, &ns, &dir, &ws, sid, Some(3), 3000, 3000, epoch).await,
            SessionSyncOutcome::FailedRetry
        ));
        assert_eq!(
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors")
                .get(sid)
                .copied(),
            Some(3),
            "turn fetch failure must not advance event_cursor"
        );

        // 4. Injected suppression lookup failure -> cursor MUST still stay at 3!
        {
            let mut st = fake.lock();
            st.fail_turns = false;
            st.fail_suppression = true;
        }
        assert!(matches!(
            sync_one_session_strict(&state, &ns, &dir, &ws, sid, Some(3), 3000, 3000, epoch).await,
            SessionSyncOutcome::FailedRetry
        ));
        assert_eq!(
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors")
                .get(sid)
                .copied(),
            Some(3),
            "suppression lookup failure must not advance event_cursor"
        );

        // 5. Clear failures & verify t4 is indexed on retry.
        fake.lock().fail_suppression = false;
        assert!(matches!(
            sync_one_session_strict(&state, &ns, &dir, &ws, sid, Some(3), 3000, 3000, epoch).await,
            SessionSyncOutcome::Updated
        ));
        assert_eq!(
            sqlite_impl::load_cursors_and_prune(&state, &dir, &ws.0, &allowed, epoch)
                .expect("cursors")
                .get(sid)
                .copied(),
            Some(4)
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "recovered epsilon",
                RoostSearchOrder::Recent,
                2,
                160,
                3000,
                None
            )
            .expect("epsilon")
            .0
            .len(),
            1
        );

        // 6. Suppress (recall) t2 and emit a change event for t2 -> old text must be deleted!
        {
            let mut st = fake.lock();
            st.suppressed_turn_ids.insert(t2.to_owned());
            let recalled_turn = st.turns[1].1.clone();
            st.turns.push((t2.to_owned(), recalled_turn));
        }
        assert!(matches!(
            sync_one_session_strict(&state, &ns, &dir, &ws, sid, Some(4), 4000, 4000, epoch).await,
            SessionSyncOutcome::Updated
        ));
        assert!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "recalled beta",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None
            )
            .expect("recalled gone")
            .0
            .is_empty(),
            "suppressed turn text must be removed on incremental update"
        );
        assert_eq!(
            sqlite_impl::query_sync(
                &state,
                &dir,
                &ws.0,
                &allowed,
                "initial alpha",
                RoostSearchOrder::Recent,
                2,
                160,
                4000,
                None
            )
            .expect("alpha intact")
            .0
            .len(),
            1
        );

        srv_task.abort();
        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    #[ignore = "run explicitly in release mode for 2k+10k scale benchmark"]
    fn benchmark_roost_search_scale_2k_plus_10k() {
        let dir = temp_dir("scale-bench");
        let ws = "ws-scale";
        let state = workspace_state(&dir, ws);
        let epoch = state.current_epoch();
        let small_sessions = 2_000usize;
        let big_turns = 10_000usize;
        let now = 1_764_600_000_000u64;

        let build_start = std::time::Instant::now();
        let mut allowed = HashSet::with_capacity(small_sessions + 1);

        // 2,000 regular sessions (10 turns each = 20,000 turns).
        for s in 0..small_sessions {
            let sid = format!("sess-{s:04}");
            allowed.insert(sid.clone());
            let mut entries = Vec::with_capacity(10);
            for t in 0..10 {
                let role = if t % 2 == 0 { "user" } else { "assistant" };
                let text = format!(
                    "Session {s} turn {t}: discussing architecture convergence and whenVisible room_expiry 对话搜索索引性能测试."
                );
                entries.push(make_entry(
                    &format!("m-{s}-{t}"),
                    role,
                    "2026-12-01T12:00:00Z",
                    json!([{ "type": "text", "text": text }]),
                ));
            }
            sqlite_impl::replace_session_guarded(
                &state,
                &dir,
                ws,
                &sid,
                10,
                now - (s as u64) * 1_000,
                now,
                &entries,
                &[],
                epoch,
                0,
            )
            .expect("small upsert");
        }

        // One giant 10,000-message session.
        let big_sid = "sess-giant-10k".to_owned();
        allowed.insert(big_sid.clone());
        let mut big_entries = Vec::with_capacity(big_turns);
        for t in 0..big_turns {
            let role = if t % 2 == 0 { "user" } else { "assistant" };
            let text = format!(
                "Giant turn {t}: needle-{t} checking whenVisible room_expiry and 对话搜索 performance under load."
            );
            big_entries.push(make_entry(
                &format!("big-{t}"),
                role,
                "2026-12-01T12:00:00Z",
                json!([{ "type": "text", "text": text }]),
            ));
        }
        let big_start = std::time::Instant::now();
        sqlite_impl::replace_session_guarded(
            &state,
            &dir,
            ws,
            &big_sid,
            big_turns as u64,
            now,
            now,
            &big_entries,
            &[],
            epoch,
            0,
        )
        .expect("giant upsert");
        let big_build_ms = big_start.elapsed().as_millis();
        let total_build_ms = build_start.elapsed().as_millis();

        let first_q = std::time::Instant::now();
        let (groups, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "needle-9999",
            RoostSearchOrder::Recent,
            2,
            160,
            now,
            None,
        )
        .expect("exact needle query");
        let first_query_ms = first_q.elapsed().as_millis();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].session_id, "sess-giant-10k");

        let broad_q = std::time::Instant::now();
        let (broad_groups, _) = sqlite_impl::query_sync(
            &state,
            &dir,
            ws,
            &allowed,
            "对话搜索",
            RoostSearchOrder::Relevant,
            2,
            160,
            now,
            None,
        )
        .expect("broad query");
        let broad_query_ms = broad_q.elapsed().as_millis();
        assert_eq!(broad_groups.len(), small_sessions + 1);

        // Incremental single-turn append on the 10k session (simulates streaming/sending while indexed).
        let inc_start = std::time::Instant::now();
        let new_turn = make_entry(
            "big-10000",
            "user",
            "2026-12-01T12:05:00Z",
            json!([{ "type": "text", "text": "live-append-token after 10k turns" }]),
        );
        sqlite_impl::patch_session_turns_guarded(
            &state,
            &dir,
            ws,
            &big_sid,
            (big_turns + 1) as u64,
            now + 1000,
            &[],
            &[],
            &[],
            &[new_turn],
            &[],
            epoch,
            0,
        )
        .expect("incremental append");
        let inc_append_ms = inc_start.elapsed().as_millis();

        let path = db_path(&dir, ws);
        let db_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let wal_bytes = {
            let mut p = path.as_os_str().to_os_string();
            p.push("-wal");
            std::fs::metadata(Path::new(&p))
                .map(|m| m.len())
                .unwrap_or(0)
        };
        eprintln!(
            "ROOST_SCALE_BENCH sessions={} total_turns={} total_build_ms={total_build_ms} giant_10k_build_ms={big_build_ms} exact_query_ms={first_query_ms} broad_2k_query_ms={broad_query_ms} inc_append_10k_ms={inc_append_ms} db_bytes={db_bytes} wal_bytes={wal_bytes}",
            small_sessions + 1,
            small_sessions * 10 + big_turns
        );
        drop(std::fs::remove_dir_all(&dir));
    }
}
