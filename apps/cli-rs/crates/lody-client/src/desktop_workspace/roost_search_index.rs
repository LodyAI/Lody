//! Local, rebuildable SQLite FTS5 content index for Roost Sessions in plaintext cloud
//! and local workspaces (`specs/conversation-search.md`, draft).
//!
//! Guarantees:
//! - Strictly local derived cache under `<native_repo_data_dir>/roost-search/<hex(ws)>.db`.
//! - Never uploaded, replicated, or included in Streams traffic; no wire format changes.
//! - Feeds incrementally from `ReadMode::LocalOnly` Roost history without downloading remote rooms.
//! - Encrypted workspaces are never indexed here.
//! - SQLite `secure_delete = ON`, FTS5 `secure-delete`, truncating WAL checkpoints on deletes,
//!   and persisted pending-drop markers for crash-safe workspace removal.
//! - Logs carry counts only — never queries or snippets.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::RoostQuery;
use loro_repo_client::{Namespace, ReadMode};
use parking_lot::Mutex;
use serde_json::{Value, json};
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
const MAX_LOCAL_HEADERS_PER_SESSION: usize = 20_000;
const MAX_FIELD_CHARS: usize = 128 * 1024;
const MS_PER_DAY: f64 = 86_400_000.0;
const RECENCY_DECAY_HALF_LIFE_DAYS: f64 = 30.0;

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
                _ => {
                    // Reasoning, thinking, tool_call, system_notice, etc. are excluded (Spec C1).
                }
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

/// Builds a compact snippet around the first match and computes UTF-16 code-unit highlight
/// intervals matching `command-palette-view.tsx` (`text.slice(start, end)`).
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

    // Build folded text alongside per-char raw byte offsets so match spans map back accurately
    // even when NFKC/case-folding changes character counts.
    let mut folded = String::with_capacity(raw_text.len());
    let mut char_map: Vec<(usize, usize)> = Vec::new(); // (folded_byte_start, raw_byte_start)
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
                    let next_raw = raw_text[cur..]
                        .chars()
                        .next()
                        .map_or(raw_text.len(), |c| cur + c.len_utf8());
                    next_raw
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

    // Choose snippet window centered around the first match.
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
// File paths & crash-safe drop markers
// ---------------------------------------------------------------------------

fn db_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(ROOST_SEARCH_DIR)
        .join(format!("{}.db", hex::encode(workspace_id.as_bytes())))
}

fn pending_drop_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(PENDING_ROOST_DROPS_DIR)
        .join(format!("{}.json", hex::encode(workspace_id.as_bytes())))
}

fn tracked_workspace_path(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir
        .join(ROOST_TRACKED_WORKSPACES_DIR)
        .join(format!("{}.json", hex::encode(workspace_id.as_bytes())))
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

pub(super) fn persist_pending_roost_drop(data_dir: &Path, workspace_id: &str) {
    drop(atomic_write_json(
        &pending_drop_path(data_dir, workspace_id),
        &json!({ "workspaceId": workspace_id }),
    ));
}

#[derive(Default)]
pub(super) struct RoostSearchCancelRegistry {
    next_id: std::sync::atomic::AtomicU64,
    tokens: Mutex<HashMap<(String, String), (u64, CancellationToken)>>,
}

impl RoostSearchCancelRegistry {
    pub(super) fn register(&self, ws_id: &str, query_id: &str) -> (u64, CancellationToken) {
        let generation = self
            .next_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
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

        CREATE INDEX IF NOT EXISTS idx_roost_entries_session ON roost_entries(session_id);
        CREATE INDEX IF NOT EXISTS idx_roost_entries_time ON roost_entries(time_ms DESC);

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

    fn open_db(data_dir: &Path, workspace_id: &str) -> PortResult<Connection> {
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
        // Enable FTS5 secure-delete so deleted text is overwritten inside FTS segments too.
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

    pub(super) fn drop_workspace_sync(data_dir: &Path, workspace_id: &str) {
        let path = db_path(data_dir, workspace_id);
        secure_truncate_and_remove(&path);
        remove_file_if_present(&tracked_workspace_path(data_dir, workspace_id));
        remove_file_if_present(&pending_drop_path(data_dir, workspace_id));
    }

    pub(super) fn ensure_pending_drop_applied(data_dir: &Path, workspace_id: &str) {
        if pending_drop_path(data_dir, workspace_id).exists() {
            drop_workspace_sync(data_dir, workspace_id);
        }
    }

    pub(super) fn open_and_check_cursors(
        data_dir: &Path,
        workspace_id: &str,
        allowed: &HashSet<String>,
    ) -> PortResult<(HashMap<String, u64>, bool)> {
        ensure_pending_drop_applied(data_dir, workspace_id);
        let conn = open_db(data_dir, workspace_id)?;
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
        let pruned = !stale_ids.is_empty();
        if pruned {
            let tx = conn.unchecked_transaction().map_err(internal)?;
            for sid in stale_ids {
                tx.execute(
                    "DELETE FROM roost_entries WHERE session_id = ?1",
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
        Ok((cursors, pruned))
    }

    pub(super) fn upsert_session_entries(
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
        event_cursor: u64,
        last_time_ms: u64,
        indexed_at_ms: u64,
        entries: &[SearchableEntry],
    ) -> PortResult<()> {
        ensure_pending_drop_applied(data_dir, workspace_id);
        let mut conn = open_db(data_dir, workspace_id)?;
        let tx = conn.transaction().map_err(internal)?;
        tx.execute(
            "DELETE FROM roost_entries WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(internal)?;
        {
            let mut insert = tx
                .prepare_cached(
                    "INSERT INTO roost_entries (session_id, message_id, source, time_ms, raw_text, folded_text)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(internal)?;
            for e in entries {
                insert
                    .execute(params![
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
        Ok(())
    }

    pub(super) fn delete_session_sync(
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<()> {
        let path = db_path(data_dir, workspace_id);
        if !path.exists() {
            return Ok(());
        }
        let conn = open_db(data_dir, workspace_id)?;
        let tx = conn.unchecked_transaction().map_err(internal)?;
        tx.execute(
            "DELETE FROM roost_entries WHERE session_id = ?1",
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
        data_dir: &Path,
        workspace_id: &str,
        allowed: &HashSet<String>,
        unsynced_sessions: u64,
        pending_sessions: u64,
        building: bool,
    ) -> PortResult<RoostSearchStatus> {
        ensure_pending_drop_applied(data_dir, workspace_id);
        let path = db_path(data_dir, workspace_id);
        let total_readable = allowed.len() as u64;
        if !path.exists() {
            return Ok(RoostSearchStatus {
                indexed_sessions: 0,
                total_local_sessions: total_readable.saturating_sub(unsynced_sessions),
                total_readable_sessions: total_readable,
                unsynced_sessions,
                pending_sessions,
                covered_since: None,
                building,
            });
        }
        let conn = open_db(data_dir, workspace_id)?;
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
            .saturating_sub(unsynced_sessions)
            .max(indexed);
        Ok(RoostSearchStatus {
            indexed_sessions: indexed,
            total_local_sessions: total_local,
            total_readable_sessions: total_readable,
            unsynced_sessions,
            pending_sessions,
            covered_since,
            building,
        })
    }

    fn fts_phrase_quote(term: &str) -> String {
        let escaped = term.replace('"', "\"\"");
        format!("\"{escaped}\"")
    }

    pub(super) fn query_sync(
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
        ensure_pending_drop_applied(data_dir, workspace_id);
        let terms = split_query_terms(query);
        if terms.is_empty() || allowed.is_empty() {
            return Ok((Vec::new(), false));
        }
        let path = db_path(data_dir, workspace_id);
        if !path.exists() {
            return Ok((Vec::new(), false));
        }
        let conn = open_db(data_dir, workspace_id)?;

        let mut fts_terms = Vec::new();
        let mut short_terms = Vec::new();
        for term in &terms {
            if term.chars().count() >= 3 {
                fts_terms.push(fts_phrase_quote(term));
            } else {
                short_terms.push(term.clone());
            }
        }

        // Build allow-listed query with positional bindings only (never interpolating user input).
        let mut allowed_vec: Vec<&str> = allowed.iter().map(String::as_str).collect();
        allowed_vec.sort_unstable();
        let mut sql = String::new();
        let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();

        if !fts_terms.is_empty() {
            let match_expr = fts_terms.join(" ");
            bind_values.push(rusqlite::types::Value::Text(match_expr));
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

// ---------------------------------------------------------------------------
// Local-only Roost sync feeder & public module entrypoints
// ---------------------------------------------------------------------------

async fn read_local_roost_entries(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> PortResult<Option<(u64, Vec<SearchableEntry>)>> {
    if session_id.is_empty() {
        return Ok(None);
    }
    let sid = SessionId(session_id.to_owned());
    let roost = ns.roost(&session_roost_id(workspace_id, &sid));
    let cursor = match read_roost_event_cursor(&roost).await {
        Ok(c) => c,
        Err(_) => return Ok(None),
    };
    if cursor == 0 {
        return Ok(None);
    }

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
            Err(_) => return Ok(None),
        };
        let Ok(root) = json_from_wire_value(loro_repo_client::loro_repo_types::WireValue(snap))
        else {
            return Ok(None);
        };
        let Some(headers) = root.get("headers").and_then(Value::as_array) else {
            break;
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
                continue;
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
        return Ok(None);
    }

    let suppressed = next_suppressed(&roost, &turn_ids).await.unwrap_or_default();
    let mut raw_turns: Vec<RawRoostTurn> = Vec::new();
    for chunk in turn_ids.chunks(HEADER_BATCH_LIMIT) {
        if let Ok(map) = fetch_roost_turns_batch(&roost, chunk.to_vec(), ReadMode::LocalOnly).await
        {
            raw_turns.extend(map.into_values());
        }
    }
    raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    let opts = RoostProjectionOptions {
        encrypted: false,
        local_owner_hex: None,
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: None,
    };
    let (projected, _) = reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
    let mut entries = Vec::new();
    for p in projected {
        entries.extend(extract_searchable_entries(&p.entry));
    }
    Ok(Some((cursor, entries)))
}

#[cfg(feature = "sqlite-store")]
pub(super) async fn sync_roost_search_local(
    ns: &Namespace,
    data_dir: &Path,
    workspace_id: &str,
    allowed: &HashSet<String>,
    session_times: &HashMap<String, u64>,
    now_ms: u64,
    cancel: Option<&CancellationToken>,
) -> PortResult<RoostSearchStatus> {
    if allowed.is_empty() {
        let dir = data_dir.to_owned();
        let ws = workspace_id.to_owned();
        let allowed_clone = allowed.clone();
        return tokio::task::spawn_blocking(move || {
            let _ = sqlite_impl::open_and_check_cursors(&dir, &ws, &allowed_clone);
            sqlite_impl::read_status_sync(&dir, &ws, &allowed_clone, 0, 0, false)
        })
        .await
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
    }

    let (known_cursors, _) = {
        let dir = data_dir.to_owned();
        let ws = workspace_id.to_owned();
        let allowed_clone = allowed.clone();
        tokio::task::spawn_blocking(move || {
            sqlite_impl::open_and_check_cursors(&dir, &ws, &allowed_clone)
        })
        .await
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))??
    };

    // Order newest Sessions first per Spec.
    let mut ordered_ids: Vec<String> = allowed.iter().cloned().collect();
    ordered_ids.sort_by(|a, b| {
        session_times
            .get(b)
            .copied()
            .unwrap_or(0)
            .cmp(&session_times.get(a).copied().unwrap_or(0))
            .then_with(|| a.cmp(b))
    });

    let mut unsynced = 0u64;
    let mut updated = 0u64;
    let started = std::time::Instant::now();
    let ws_id = WorkspaceId(workspace_id.to_owned());
    for sid in &ordered_ids {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            break;
        }
        if sid.is_empty() {
            unsynced += 1;
            continue;
        }
        let parsed_sid = SessionId(sid.clone());
        let roost = ns.roost(&session_roost_id(&ws_id, &parsed_sid));
        let cursor = match read_roost_event_cursor(&roost).await {
            Ok(c) => c,
            Err(_) => {
                unsynced += 1;
                continue;
            }
        };
        if cursor == 0 {
            unsynced += 1;
            if known_cursors.contains_key(sid) {
                let dir = data_dir.to_owned();
                let ws = workspace_id.to_owned();
                let s = sid.clone();
                drop(
                    tokio::task::spawn_blocking(move || {
                        sqlite_impl::delete_session_sync(&dir, &ws, &s)
                    })
                    .await,
                );
            }
            continue;
        }
        if known_cursors.get(sid).copied() == Some(cursor) {
            continue;
        }
        if let Ok(Some((loaded_cursor, entries))) = read_local_roost_entries(ns, &ws_id, sid).await
        {
            let last_time = entries
                .iter()
                .map(|e| e.time_ms)
                .max()
                .unwrap_or_else(|| session_times.get(sid).copied().unwrap_or(0));
            let dir = data_dir.to_owned();
            let ws = workspace_id.to_owned();
            let s = sid.clone();
            tokio::task::spawn_blocking(move || {
                sqlite_impl::upsert_session_entries(
                    &dir,
                    &ws,
                    &s,
                    loaded_cursor,
                    last_time,
                    now_ms,
                    &entries,
                )
            })
            .await
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))??;
            updated += 1;
        } else {
            unsynced += 1;
        }
    }

    if updated > 0 {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id,
            updated_sessions = updated,
            unsynced_sessions = unsynced,
            duration_ms = started.elapsed().as_millis() as u64,
            "roost local search index updated"
        );
    }

    let dir = data_dir.to_owned();
    let ws = workspace_id.to_owned();
    let allowed_clone = allowed.clone();
    tokio::task::spawn_blocking(move || {
        sqlite_impl::read_status_sync(&dir, &ws, &allowed_clone, unsynced, 0, false)
    })
    .await
    .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
}

#[cfg(feature = "sqlite-store")]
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
    let dir = data_dir.to_owned();
    let ws = workspace_id.to_owned();
    let allowed_clone = allowed.clone();
    let q = query.to_owned();
    tokio::task::spawn_blocking(move || {
        sqlite_impl::query_sync(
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

#[cfg(feature = "sqlite-store")]
pub(super) fn drop_roost_search_workspace(data_dir: &Path, workspace_id: &str) {
    sqlite_impl::drop_workspace_sync(data_dir, workspace_id);
}

#[cfg(feature = "sqlite-store")]
pub(super) fn delete_roost_search_session(
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<()> {
    sqlite_impl::delete_session_sync(data_dir, workspace_id, session_id)
}

#[cfg(not(feature = "sqlite-store"))]
pub(super) async fn sync_roost_search_local(
    _ns: &Namespace,
    _data_dir: &Path,
    _workspace_id: &str,
    allowed: &HashSet<String>,
    _session_times: &HashMap<String, u64>,
    _now_ms: u64,
    _cancel: Option<&CancellationToken>,
) -> PortResult<RoostSearchStatus> {
    let count = allowed.len() as u64;
    Ok(RoostSearchStatus {
        total_readable_sessions: count,
        unsynced_sessions: count,
        ..Default::default()
    })
}

#[cfg(not(feature = "sqlite-store"))]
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
pub(super) fn drop_roost_search_workspace(_data_dir: &Path, _workspace_id: &str) {}

#[cfg(not(feature = "sqlite-store"))]
pub(super) fn delete_roost_search_session(
    _data_dir: &Path,
    _workspace_id: &str,
    _session_id: &str,
) -> PortResult<()> {
    Ok(())
}

// ---------------------------------------------------------------------------
// Tests & index size/latency measurement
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
        let user = json!({
            "id": "u1",
            "role": "user",
            "timestamp": "2026-12-01T00:00:00Z",
            "items": [{ "type": "text", "text": "hello alpha" }]
        });
        assert_eq!(extract_searchable_entries(&user).len(), 1);
        assert_eq!(extract_searchable_entries(&user)[0].source, "user");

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
            assert!(!e.raw_text.contains("tool input"));
            assert!(!e.raw_text.contains("tool output"));
        }
    }

    #[test]
    fn matches_single_cjk_trad_simp_case_nfkc_and_identifiers_with_utf16_highlights() {
        let dir = temp_dir("matching");
        let ws = "ws-plain-1";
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
        sqlite_impl::upsert_session_entries(
            &dir,
            ws,
            "s1",
            10,
            1_764_547_260_000,
            1_764_547_260_000,
            &entries,
        )
        .expect("upsert");

        // Single Chinese character
        let (groups, _) = sqlite_impl::query_sync(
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

        // Traditional query matches Simplified and vice versa
        let (trad, _) = sqlite_impl::query_sync(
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

        // Partial identifier + case folding
        let (ident, _) = sqlite_impl::query_sync(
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

        // Full-width NFKC normalization
        let (nfkc, _) = sqlite_impl::query_sync(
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

        // FTS5 syntax chars must not crash or inject
        let (punct, _) = sqlite_impl::query_sync(
            &dir,
            ws,
            &allowed,
            "room_expiry*",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("punct safe");
        assert!(punct.is_empty());
        let (exact_ident, _) = sqlite_impl::query_sync(
            &dir,
            ws,
            &allowed,
            "room_expiry",
            RoostSearchOrder::Recent,
            2,
            160,
            1_764_547_260_000,
            None,
        )
        .expect("exact ident");
        assert_eq!(exact_ident.len(), 1);

        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn enforces_allowlist_ordering_weights_deletion_and_pending_drop() {
        let dir = temp_dir("lifecycle");
        let ws = "ws-plain-2";
        let now = 1_764_600_000_000u64;
        sqlite_impl::upsert_session_entries(
            &dir,
            ws,
            "s-assistant",
            1,
            now - 1_000,
            now,
            &[make_entry(
                "a1",
                "assistant",
                "2026-12-01T14:39:59Z",
                json!([{ "type": "text", "text": "alpha" }]),
            )],
        )
        .expect("upsert s-assistant");
        sqlite_impl::upsert_session_entries(
            &dir,
            ws,
            "s-user",
            1,
            now - 2_000,
            now,
            &[make_entry(
                "u1",
                "user",
                "2026-12-01T14:39:58Z",
                json!([{ "type": "text", "text": "alpha" }]),
            )],
        )
        .expect("upsert s-user");
        sqlite_impl::upsert_session_entries(
            &dir,
            ws,
            "s-secret",
            1,
            now,
            now,
            &[make_entry(
                "x1",
                "user",
                "2026-12-01T14:40:00Z",
                json!([{ "type": "text", "text": "alpha" }]),
            )],
        )
        .expect("upsert s-secret");

        let allowed = HashSet::from(["s-assistant".to_owned(), "s-user".to_owned()]);
        let (recent, _) = sqlite_impl::query_sync(
            &dir,
            ws,
            &allowed,
            "alpha",
            RoostSearchOrder::Recent,
            2,
            160,
            now,
            None,
        )
        .expect("recent");
        assert_eq!(
            recent
                .iter()
                .map(|g| g.session_id.as_str())
                .collect::<Vec<_>>(),
            vec!["s-assistant", "s-user"]
        );

        let (relevant, _) = sqlite_impl::query_sync(
            &dir,
            ws,
            &allowed,
            "alpha",
            RoostSearchOrder::Relevant,
            2,
            160,
            now,
            None,
        )
        .expect("relevant");
        assert_eq!(
            relevant
                .iter()
                .map(|g| g.session_id.as_str())
                .collect::<Vec<_>>(),
            vec!["s-user", "s-assistant"]
        );

        // Session delete removes content cleanly.
        sqlite_impl::delete_session_sync(&dir, ws, "s-user").expect("delete session");
        let (after_del, _) = sqlite_impl::query_sync(
            &dir,
            ws,
            &allowed,
            "alpha",
            RoostSearchOrder::Recent,
            2,
            160,
            now,
            None,
        )
        .expect("after del");
        assert_eq!(
            after_del
                .iter()
                .map(|g| g.session_id.as_str())
                .collect::<Vec<_>>(),
            vec!["s-assistant"]
        );

        // Pending drop marker survives crash and wipes DB on next access.
        persist_pending_roost_drop(&dir, ws);
        let (after_drop, _) = sqlite_impl::query_sync(
            &dir,
            ws,
            &allowed,
            "alpha",
            RoostSearchOrder::Recent,
            2,
            160,
            now,
            None,
        )
        .expect("after drop");
        assert!(after_drop.is_empty());
        assert!(!db_path(&dir, ws).exists());

        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn benchmark_roost_search_index_size_and_build_time() {
        let dir = temp_dir("bench");
        let ws = "ws-bench";
        let sessions = 200usize;
        let turns_per_session = 20usize;
        let now = 1_764_600_000_000u64;
        let allowed: HashSet<String> = (0..sessions).map(|i| format!("sess-{i:04}")).collect();

        let started = std::time::Instant::now();
        for s in 0..sessions {
            let sid = format!("sess-{s:04}");
            let mut entries = Vec::with_capacity(turns_per_session);
            for t in 0..turns_per_session {
                let role = if t % 2 == 0 { "user" } else { "assistant" };
                let text = format!(
                    "Session {s} turn {t}: checking whenVisible and room_expiry handling for 对话搜索索引性能测试 with realistic payload text about architecture convergence and offline recovery."
                );
                entries.push(make_entry(
                    &format!("m-{s}-{t}"),
                    role,
                    "2026-12-01T12:00:00Z",
                    json!([{ "type": "text", "text": text }]),
                ));
            }
            sqlite_impl::upsert_session_entries(
                &dir,
                ws,
                &sid,
                (t_cursor(turns_per_session)) as u64,
                now,
                now,
                &entries,
            )
            .expect("bench upsert");
        }
        let build_ms = started.elapsed().as_millis();

        let q_start = std::time::Instant::now();
        let (groups, _) = sqlite_impl::query_sync(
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
        .expect("bench query");
        let query_ms = q_start.elapsed().as_millis();
        assert_eq!(groups.len(), sessions);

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
            "ROOST_SEARCH_BENCH sessions={sessions} turns={} build_ms={build_ms} query_ms={query_ms} db_bytes={db_bytes} wal_bytes={wal_bytes}",
            sessions * turns_per_session
        );
        drop(std::fs::remove_dir_all(&dir));
    }

    fn t_cursor(n: usize) -> usize {
        n
    }
}
