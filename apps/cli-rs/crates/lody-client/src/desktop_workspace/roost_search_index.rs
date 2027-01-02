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
use loro_repo_client::loro_repo_types::{
    ClientRequest, RepoError, RoomKey, RoomKind, RoostQuery, RpcResult, WireValue,
};
use loro_repo_client::{ClientError, Namespace, ReadMode, RepoClient, RoostHandle};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use unicode_normalization::UnicodeNormalization as _;

#[cfg(feature = "sqlite-store")]
use rusqlite::{Connection, OpenFlags, params};

use super::search::{atomic_write_json, remove_file_if_present};
use crate::error::map_client_err;
use crate::rooms::{json_from_wire_value, session_roost_id};
use crate::roost_index_client::next_suppressed;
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
const MAX_RETRY_ATTEMPTS: u32 = 4;
const BASE_RETRY_BACKOFF_MS: u64 = 2_000;
const MAX_RETRY_BACKOFF_MS: u64 = 16_000;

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

const MAX_SUPPLEMENTAL_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RoostSessionSearchState {
    Indexing,
    Stale,
    Ready,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SupplementalEntry {
    message_id: String,
    time_ms: u64,
    folded_text: String,
}

#[derive(Debug, Clone)]
struct SessionSupplementalCache {
    session_id: String,
    event_cursor: u64,
    entries_by_msg: HashMap<String, SupplementalEntry>,
    turn_to_msgs: HashMap<String, HashSet<String>>,
    msg_to_turns: HashMap<String, HashSet<String>>,
    total_bytes: usize,
    truncated: bool,
}

impl SessionSupplementalCache {
    fn new(session_id: String, event_cursor: u64, truncated: bool) -> Self {
        Self {
            session_id,
            event_cursor,
            entries_by_msg: HashMap::new(),
            turn_to_msgs: HashMap::new(),
            msg_to_turns: HashMap::new(),
            total_bytes: 0,
            truncated,
        }
    }

    fn from_entries(
        session_id: String,
        event_cursor: u64,
        entries: Vec<SupplementalEntry>,
        links: &[TurnLinkRow],
        truncated: bool,
    ) -> Self {
        let mut cache = Self::new(session_id, event_cursor, truncated);
        for item in entries {
            cache.insert_entry(item);
        }
        cache.insert_links(links);
        cache
    }

    fn remove_message(&mut self, msg_id: &str) {
        if let Some(old) = self.entries_by_msg.remove(msg_id) {
            self.total_bytes = self.total_bytes.saturating_sub(old.folded_text.len());
        }
        if let Some(turns) = self.msg_to_turns.remove(msg_id) {
            for tid in turns {
                if let Some(msgs) = self.turn_to_msgs.get_mut(&tid) {
                    msgs.remove(msg_id);
                    if msgs.is_empty() {
                        self.turn_to_msgs.remove(&tid);
                    }
                }
            }
        }
    }

    fn remove_turn(&mut self, turn_id: &str) {
        let Some(msgs) = self.turn_to_msgs.remove(turn_id) else {
            return;
        };
        for msg_id in msgs {
            self.remove_message(&msg_id);
        }
    }

    fn insert_entry(&mut self, item: SupplementalEntry) {
        if let Some(old) = self.entries_by_msg.remove(&item.message_id) {
            self.total_bytes = self.total_bytes.saturating_sub(old.folded_text.len());
        }
        let next_bytes = self.total_bytes.saturating_add(item.folded_text.len());
        if next_bytes > MAX_SUPPLEMENTAL_BYTES {
            self.truncated = true;
            return;
        }
        self.total_bytes = next_bytes;
        self.entries_by_msg.insert(item.message_id.clone(), item);
    }

    fn insert_links(&mut self, links: &[TurnLinkRow]) {
        for link in links {
            if !self.entries_by_msg.contains_key(&link.message_id) {
                continue;
            }
            self.turn_to_msgs
                .entry(link.turn_id.clone())
                .or_default()
                .insert(link.message_id.clone());
            self.msg_to_turns
                .entry(link.message_id.clone())
                .or_default()
                .insert(link.turn_id.clone());
        }
    }

    fn linked_turn_ids(&self, seed_turn_ids: &HashSet<String>) -> Vec<String> {
        let mut msg_ids = HashSet::new();
        for tid in seed_turn_ids {
            if let Some(msgs) = self.turn_to_msgs.get(tid) {
                for mid in msgs {
                    msg_ids.insert(mid.clone());
                }
            }
        }
        let mut extra = HashSet::new();
        for mid in msg_ids {
            if let Some(turns) = self.msg_to_turns.get(&mid) {
                for tid in turns {
                    if !seed_turn_ids.contains(tid) {
                        extra.insert(tid.clone());
                    }
                }
            }
        }
        extra.into_iter().collect()
    }

    fn apply_delta(
        &mut self,
        new_cursor: u64,
        remove_message_ids: &[String],
        remove_turn_ids: &[String],
        entries: &[SupplementalEntry],
        links: &[TurnLinkRow],
    ) {
        for msg_id in remove_message_ids {
            self.remove_message(msg_id);
        }
        for turn_id in remove_turn_ids {
            self.remove_turn(turn_id);
        }
        for item in entries {
            self.insert_entry(item.clone());
        }
        self.insert_links(links);
        self.event_cursor = new_cursor;
    }
}

#[derive(Debug)]
enum IncrementalSuppUpdate {
    Full(SessionSupplementalCache),
    Delta {
        prev_cursor: u64,
        new_cursor: u64,
        remove_message_ids: Vec<String>,
        remove_turn_ids: Vec<String>,
        entries: Vec<SupplementalEntry>,
        links: Vec<TurnLinkRow>,
    },
    NoChange {
        prev_cursor: u64,
        new_cursor: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RoostSessionSearchHit {
    pub message_id: String,
    pub time_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RoostSessionSearchResult {
    pub state: RoostSessionSearchState,
    pub matches: Vec<RoostSessionSearchHit>,
    pub truncated: bool,
    pub indexed_cursor: Option<u64>,
    pub supplemental_cursor: Option<u64>,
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

/// Extracts ephemeral in-session-only `thought` and `bot_message` text so
/// in-session search matches Stable while keeping the on-disk SQLite index
/// strictly Spec C1 (no reasoning stored on disk, global search unchanged).
fn extract_supplemental_entries(entry: &Value) -> Vec<SupplementalEntry> {
    let Some(message_id) = entry
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    let time_ms = parse_entry_time_ms(entry);
    let mut parts: Vec<&str> = Vec::new();
    if let Some(items) = entry.get("items").and_then(Value::as_array) {
        for item in items {
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            let text = match item_type {
                "thought" => item.get("text").and_then(Value::as_str),
                "bot_message" => item.get("body").and_then(Value::as_str),
                _ => None,
            };
            if let Some(t) = text
                && !t.trim().is_empty()
            {
                parts.push(t);
            }
        }
    }
    if parts.is_empty() {
        return Vec::new();
    }
    let joined = parts.join("\n");
    let folded = fold_for_search(&joined);
    if folded.trim().is_empty() {
        return Vec::new();
    }
    vec![SupplementalEntry {
        message_id: message_id.to_owned(),
        time_ms,
        folded_text: folded,
    }]
}

fn match_supplemental_entries(
    cache: &SessionSupplementalCache,
    terms: &[String],
    max_matches: usize,
) -> (Vec<RoostSessionSearchHit>, bool) {
    if terms.is_empty() {
        return (Vec::new(), cache.truncated);
    }
    let mut matched: Vec<RoostSessionSearchHit> = cache
        .entries_by_msg
        .values()
        .filter(|entry| terms.iter().all(|term| entry.folded_text.contains(term)))
        .map(|entry| RoostSessionSearchHit {
            message_id: entry.message_id.clone(),
            time_ms: entry.time_ms,
        })
        .collect();
    matched.sort_by(|a, b| {
        a.time_ms
            .cmp(&b.time_ms)
            .then_with(|| a.message_id.cmp(&b.message_id))
    });
    let mut truncated = cache.truncated;
    if matched.len() > max_matches {
        truncated = true;
        matched.truncate(max_matches);
    }
    (matched, truncated)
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
    repo_client: Arc<RepoClient>,
    ns: Namespace,
    allowed: HashSet<String>,
    session_times: HashMap<String, u64>,
    now_ms: u64,
    encrypted: bool,
    local_owner_hex: Option<String>,
}

struct WorkerHandle {
    id: u64,
    cancel: CancellationToken,
    join: tokio::task::JoinHandle<()>,
}

struct SessionRetry {
    attempts: u32,
    exhausted: bool,
}

#[derive(Default)]
struct RetryTracker {
    /// Failed sessions awaiting bounded backoff retry or marked exhausted until next kick.
    sessions: HashMap<String, SessionRetry>,
    /// Sessions whose local Roost bodies are currently missing (`not_found` / `incomplete` /
    /// omitted). Counted in `unsynced_sessions`, never retried in the background loop.
    unsynced: HashSet<String>,
    /// Consecutive `load_cursors_and_prune` failures (bounded by `MAX_RETRY_ATTEMPTS`).
    cursor_load_failures: u32,
    cursor_load_exhausted: bool,
}

#[cfg(feature = "sqlite-store")]
impl RetryTracker {
    fn reset_exhausted_for_new_kick(&mut self) {
        self.unsynced.clear();
        self.sessions.retain(|_, entry| !entry.exhausted);
        if self.cursor_load_exhausted {
            self.cursor_load_failures = 0;
            self.cursor_load_exhausted = false;
        }
    }

    fn record_session_outcome(&mut self, sid: &str, outcome: &SessionSyncOutcome) {
        match outcome {
            SessionSyncOutcome::UpToDate | SessionSyncOutcome::Updated => {
                self.sessions.remove(sid);
                self.unsynced.remove(sid);
            }
            SessionSyncOutcome::Unsynced => {
                self.sessions.remove(sid);
                self.unsynced.insert(sid.to_owned());
            }
            SessionSyncOutcome::FailedRetry => {
                self.unsynced.remove(sid);
                let entry = self
                    .sessions
                    .entry(sid.to_owned())
                    .or_insert_with(|| SessionRetry {
                        attempts: 0,
                        exhausted: false,
                    });
                entry.attempts = entry.attempts.saturating_add(1);
                entry.exhausted = entry.attempts >= MAX_RETRY_ATTEMPTS;
            }
        }
    }

    fn pending_count(&self) -> u64 {
        self.sessions.values().filter(|e| !e.exhausted).count() as u64
    }

    fn unsynced_count(&self) -> u64 {
        let exhausted = self.sessions.values().filter(|e| e.exhausted).count() as u64;
        self.unsynced.len() as u64 + exhausted
    }

    fn next_retry_delay(&self) -> Option<std::time::Duration> {
        let mut min_attempts: Option<u32> = None;
        if self.cursor_load_failures > 0 && !self.cursor_load_exhausted {
            min_attempts = Some(self.cursor_load_failures);
        }
        for entry in self.sessions.values() {
            if !entry.exhausted {
                min_attempts = Some(match min_attempts {
                    Some(cur) => cur.min(entry.attempts),
                    None => entry.attempts,
                });
            }
        }
        min_attempts.map(retry_backoff_duration)
    }

    fn pending_session_ids(&self) -> Vec<String> {
        self.sessions
            .iter()
            .filter(|(_, e)| !e.exhausted)
            .map(|(sid, _)| sid.clone())
            .collect()
    }
}

fn retry_backoff_duration(attempts: u32) -> std::time::Duration {
    let shift = attempts.saturating_sub(1).min(8);
    let ms = BASE_RETRY_BACKOFF_MS
        .saturating_mul(1u64 << shift)
        .min(MAX_RETRY_BACKOFF_MS);
    std::time::Duration::from_millis(ms)
}

struct WorkspaceIndexState {
    epoch: AtomicU64,
    session_gen: AtomicU64,
    next_worker_id: AtomicU64,
    disabled: AtomicBool,
    /// Serializes DB writes, supplemental cache writes, session deletes, and workspace drops so
    /// no late write can recreate a dropped index file or resurrect a deleted session.
    /// Lock order: `write_gate` -> `supplemental_cache` -> `deleted_sessions`.
    write_gate: Mutex<()>,
    deleted_sessions: Mutex<HashMap<String, u64>>,
    single_session_inflight: Mutex<HashSet<String>>,
    supplemental_cache: Mutex<Option<SessionSupplementalCache>>,
    progress: Mutex<LiveProgress>,
    retry: Mutex<RetryTracker>,
    snapshot: Mutex<Option<SyncSnapshot>>,
    wake: Notify,
    #[cfg(test)]
    pass_done: Notify,
    worker: tokio::sync::Mutex<Option<WorkerHandle>>,
}

impl WorkspaceIndexState {
    fn new() -> Self {
        Self {
            epoch: AtomicU64::new(0),
            session_gen: AtomicU64::new(0),
            next_worker_id: AtomicU64::new(1),
            disabled: AtomicBool::new(false),
            write_gate: Mutex::new(()),
            deleted_sessions: Mutex::new(HashMap::new()),
            single_session_inflight: Mutex::new(HashSet::new()),
            supplemental_cache: Mutex::new(None),
            progress: Mutex::new(LiveProgress::default()),
            retry: Mutex::new(RetryTracker::default()),
            snapshot: Mutex::new(None),
            wake: Notify::new(),
            #[cfg(test)]
            pass_done: Notify::new(),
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

    /// Atomically checks workspace epoch, `can_write`, and per-session deletion generation under
    /// `write_gate -> supplemental_cache -> deleted_sessions` before writing `cache`.
    fn store_supplemental_cache_guarded(
        &self,
        data_dir: &Path,
        ws_id: &str,
        expected_epoch: u64,
        start_gen: u64,
        cache: SessionSupplementalCache,
    ) -> bool {
        let _gate = self.write_gate.lock();
        let mut supp = self.supplemental_cache.lock();
        let deleted = self
            .deleted_sessions
            .lock()
            .get(&cache.session_id)
            .is_some_and(|&del_gen| del_gen > start_gen);
        if !self.can_write(data_dir, ws_id, expected_epoch) || deleted {
            return false;
        }
        *supp = Some(cache);
        true
    }

    /// Applies an incremental supplemental update only if workspace epoch, `can_write`, and
    /// deletion generation still hold AND the existing cache matches `(session_id, prev_cursor)`.
    #[allow(clippy::too_many_arguments)]
    fn apply_supplemental_update_guarded(
        &self,
        data_dir: &Path,
        ws_id: &str,
        session_id: &str,
        expected_epoch: u64,
        start_gen: u64,
        update: IncrementalSuppUpdate,
    ) -> bool {
        match update {
            IncrementalSuppUpdate::Full(cache) => self.store_supplemental_cache_guarded(
                data_dir,
                ws_id,
                expected_epoch,
                start_gen,
                cache,
            ),
            IncrementalSuppUpdate::NoChange {
                prev_cursor,
                new_cursor,
            } => {
                let _gate = self.write_gate.lock();
                let mut supp = self.supplemental_cache.lock();
                let deleted = self
                    .deleted_sessions
                    .lock()
                    .get(session_id)
                    .is_some_and(|&del_gen| del_gen > start_gen);
                if !self.can_write(data_dir, ws_id, expected_epoch) || deleted {
                    return false;
                }
                if let Some(cache) = supp.as_mut()
                    && cache.session_id == session_id
                    && cache.event_cursor == prev_cursor
                {
                    cache.event_cursor = new_cursor;
                    return true;
                }
                false
            }
            IncrementalSuppUpdate::Delta {
                prev_cursor,
                new_cursor,
                remove_message_ids,
                remove_turn_ids,
                entries,
                links,
            } => {
                let _gate = self.write_gate.lock();
                let mut supp = self.supplemental_cache.lock();
                let deleted = self
                    .deleted_sessions
                    .lock()
                    .get(session_id)
                    .is_some_and(|&del_gen| del_gen > start_gen);
                if !self.can_write(data_dir, ws_id, expected_epoch) || deleted {
                    return false;
                }
                if let Some(cache) = supp.as_mut()
                    && cache.session_id == session_id
                    && cache.event_cursor == prev_cursor
                    && !cache.truncated
                {
                    cache.apply_delta(
                        new_cursor,
                        &remove_message_ids,
                        &remove_turn_ids,
                        &entries,
                        &links,
                    );
                    return true;
                }
                false
            }
        }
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

    fn open_db_existing_read_only(
        data_dir: &Path,
        workspace_id: &str,
    ) -> PortResult<Option<Connection>> {
        let path = db_path(data_dir, workspace_id);
        if !path.exists() {
            return Ok(None);
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&path, flags).map_err(internal)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(internal)?;
        Ok(Some(conn))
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

    pub(super) fn lookup_all_links_for_session(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<(Vec<TurnLinkRow>, Vec<String>)> {
        let _gate = state.write_gate.lock();
        let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
            return Ok((Vec::new(), Vec::new()));
        };
        let mut links = Vec::new();
        {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT turn_id, primary_id, message_id, is_primary
                     FROM roost_turn_links
                     WHERE session_id = ?1",
                )
                .map_err(internal)?;
            let rows = stmt
                .query_map(params![session_id], |row| {
                    Ok(TurnLinkRow {
                        turn_id: row.get(0)?,
                        primary_id: row.get(1)?,
                        message_id: row.get(2)?,
                        is_primary: row.get::<_, i64>(3)? != 0,
                    })
                })
                .map_err(internal)?;
            for r in rows {
                links.push(r.map_err(internal)?);
            }
        }
        let mut message_ids = Vec::new();
        {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT DISTINCT message_id FROM roost_entries WHERE session_id = ?1",
                )
                .map_err(internal)?;
            let rows = stmt
                .query_map(params![session_id], |row| row.get::<_, String>(0))
                .map_err(internal)?;
            for r in rows {
                message_ids.push(r.map_err(internal)?);
            }
        }
        Ok((links, message_ids))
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
        {
            let mut supp = state.supplemental_cache.lock();
            if supp.as_ref().is_some_and(|c| c.session_id == session_id) {
                *supp = None;
            }
        }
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
        let Some(conn) = open_db_existing_read_only(data_dir, workspace_id)? else {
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
        let Some(conn) = open_db_existing_read_only(data_dir, workspace_id)? else {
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
            // CROSS JOIN forces SQLite to drive the join from the FTS5 MATCH
            // index instead of scanning `e` by `session_id` and re-running the
            // virtual table lookup once per row.
            sql.push_str(
                "SELECT e.id, e.session_id, e.message_id, e.source, e.time_ms, -bm25(roost_fts)
                 FROM roost_fts
                 CROSS JOIN roost_entries e ON e.id = roost_fts.rowid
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

    pub(super) fn build_session_query_sql(
        fts_terms: &[String],
        short_terms: &[String],
        session_id: &str,
        max_matches: usize,
    ) -> (String, Vec<rusqlite::types::Value>) {
        let mut sql = String::new();
        let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();
        if !fts_terms.is_empty() {
            bind_values.push(rusqlite::types::Value::Text(fts_terms.join(" ")));
            // CROSS JOIN forces SQLite to drive the join from the FTS5 MATCH
            // index instead of scanning `e` by `session_id` and re-running the
            // virtual table lookup once per row.
            sql.push_str(
                "SELECT e.message_id, MIN(e.time_ms) AS first_time_ms
                 FROM roost_fts
                 CROSS JOIN roost_entries e ON e.id = roost_fts.rowid
                 WHERE roost_fts MATCH ?1",
            );
        } else {
            sql.push_str(
                "SELECT e.message_id, MIN(e.time_ms) AS first_time_ms
                 FROM roost_entries e
                 WHERE 1=1",
            );
        }
        for term in short_terms {
            bind_values.push(rusqlite::types::Value::Text(term.clone()));
            let idx = bind_values.len();
            sql.push_str(&format!(" AND instr(e.folded_text, ?{idx}) > 0"));
        }
        bind_values.push(rusqlite::types::Value::Text(session_id.to_owned()));
        let sid_idx = bind_values.len();
        bind_values.push(rusqlite::types::Value::Integer(
            max_matches.saturating_add(1) as i64,
        ));
        let limit_idx = bind_values.len();
        sql.push_str(&format!(
            " AND e.session_id = ?{sid_idx}
              GROUP BY e.message_id
              ORDER BY first_time_ms ASC, e.message_id ASC
              LIMIT ?{limit_idx}"
        ));
        (sql, bind_values)
    }

    pub(super) fn read_session_event_cursor_sync(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<Option<u64>> {
        ensure_pending_drop_applied(state, data_dir, workspace_id);
        let Some(conn) = open_db_existing_read_only(data_dir, workspace_id)? else {
            return Ok(None);
        };
        match conn.query_row(
            "SELECT event_cursor FROM roost_sessions WHERE session_id = ?1 LIMIT 1",
            params![session_id],
            |r| Ok(r.get::<_, i64>(0)?.max(0) as u64),
        ) {
            Ok(cursor) => Ok(Some(cursor)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(err) => Err(internal(err)),
        }
    }

    pub(super) fn query_session_sync(
        state: &WorkspaceIndexState,
        data_dir: &Path,
        workspace_id: &str,
        session_id: &str,
        query: &str,
        max_matches: usize,
        current_event_cursor: Option<u64>,
    ) -> PortResult<RoostSessionSearchResult> {
        ensure_pending_drop_applied(state, data_dir, workspace_id);
        let terms = split_query_terms(query);
        if terms.is_empty() || session_id.trim().is_empty() {
            return Ok(RoostSessionSearchResult {
                state: RoostSessionSearchState::Ready,
                matches: Vec::new(),
                truncated: false,
                indexed_cursor: None,
                supplemental_cursor: None,
            });
        }
        let Some(conn) = open_db_existing_read_only(data_dir, workspace_id)? else {
            return Ok(RoostSessionSearchResult {
                state: RoostSessionSearchState::Indexing,
                matches: Vec::new(),
                truncated: false,
                indexed_cursor: None,
                supplemental_cursor: None,
            });
        };
        let indexed_cursor = match conn.query_row(
            "SELECT event_cursor FROM roost_sessions WHERE session_id = ?1 LIMIT 1",
            params![session_id],
            |r| Ok(r.get::<_, i64>(0)?.max(0) as u64),
        ) {
            Ok(cursor) => cursor,
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                return Ok(RoostSessionSearchResult {
                    state: RoostSessionSearchState::Indexing,
                    matches: Vec::new(),
                    truncated: false,
                    indexed_cursor: None,
                    supplemental_cursor: None,
                });
            }
            Err(err) => return Err(internal(err)),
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

        let (sql, bind_values) =
            build_session_query_sql(&fts_terms, &short_terms, session_id, max_matches);

        let mut stmt = conn.prepare(&sql).map_err(internal)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(bind_values), |row| {
                Ok(RoostSessionSearchHit {
                    message_id: row.get(0)?,
                    time_ms: row.get::<_, i64>(1)? as u64,
                })
            })
            .map_err(internal)?;
        let mut by_msg: HashMap<String, u64> = HashMap::new();
        let mut count = 0usize;
        let mut truncated = false;
        for row in rows {
            let hit = row.map_err(internal)?;
            if count >= max_matches {
                truncated = true;
                break;
            }
            by_msg
                .entry(hit.message_id)
                .and_modify(|t| *t = (*t).min(hit.time_ms))
                .or_insert(hit.time_ms);
            count += 1;
        }

        let index_stale = current_event_cursor.is_some_and(|cur| cur > indexed_cursor);
        let supp_target_cursor = current_event_cursor.unwrap_or(indexed_cursor);
        let mut supplemental_ready = current_event_cursor.is_none() || supp_target_cursor == 0;
        let mut supplemental_cursor: Option<u64> = None;
        {
            let guard = state.supplemental_cache.lock();
            if let Some(cache) = guard.as_ref()
                && cache.session_id == session_id
            {
                supplemental_cursor = Some(cache.event_cursor);
                if cache.event_cursor == supp_target_cursor {
                    supplemental_ready = true;
                }
                if !index_stale
                    || cache.event_cursor == indexed_cursor
                    || cache.event_cursor == supp_target_cursor
                    || cache.event_cursor > 0
                {
                    let (supp_hits, supp_trunc) =
                        match_supplemental_entries(cache, &terms, max_matches);
                    if supp_trunc {
                        truncated = true;
                    }
                    for hit in supp_hits {
                        by_msg
                            .entry(hit.message_id)
                            .and_modify(|t| *t = (*t).min(hit.time_ms))
                            .or_insert(hit.time_ms);
                    }
                }
            }
        }

        let mut matches: Vec<RoostSessionSearchHit> = by_msg
            .into_iter()
            .map(|(message_id, time_ms)| RoostSessionSearchHit {
                message_id,
                time_ms,
            })
            .collect();
        matches.sort_by(|a, b| {
            a.time_ms
                .cmp(&b.time_ms)
                .then_with(|| a.message_id.cmp(&b.message_id))
        });
        if matches.len() > max_matches {
            truncated = true;
            matches.truncate(max_matches);
        }
        let result_state = if index_stale || !supplemental_ready {
            RoostSessionSearchState::Stale
        } else {
            RoostSessionSearchState::Ready
        };
        Ok(RoostSessionSearchResult {
            state: result_state,
            matches,
            truncated,
            indexed_cursor: Some(indexed_cursor),
            supplemental_cursor,
        })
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

enum FetchTurnsOutcome {
    Complete(HashMap<String, RawRoostTurn>),
    /// The `LocalOnly` read succeeded without RPC/storage error, but at least one requested turn
    /// body is absent (`status: "not_found"` / `"incomplete"` / omitted).
    MissingLocal,
    /// Actual RPC, storage, frame-budget, or JSON decode failure.
    ReadError,
}

async fn fetch_turns_strict(roost: &RoostHandle, turn_ids: &[String]) -> FetchTurnsOutcome {
    let mut out = HashMap::with_capacity(turn_ids.len());
    let mut saw_missing_local = false;
    let mut stack: Vec<Vec<String>> = turn_ids
        .chunks(HEADER_BATCH_LIMIT)
        .map(|chunk| chunk.to_vec())
        .rev()
        .collect();

    while let Some(batch) = stack.pop() {
        if batch.is_empty() {
            continue;
        }
        match roost
            .read(
                RoostQuery::Turns {
                    turn_ids: batch.clone(),
                },
                ReadMode::LocalOnly,
            )
            .await
        {
            Ok(turns_wire) => {
                let Ok(turns_json) = json_from_wire_value(WireValue(turns_wire)) else {
                    return FetchTurnsOutcome::ReadError;
                };
                let turns_root = turns_json.get("data").unwrap_or(&turns_json);
                let Some(raw_items) = turns_root.get("turns").and_then(Value::as_array) else {
                    return FetchTurnsOutcome::ReadError;
                };
                let mut found_in_batch: HashMap<String, RawRoostTurn> =
                    HashMap::with_capacity(raw_items.len());
                for item in raw_items {
                    match item.get("status").and_then(Value::as_str) {
                        Some("found") => {
                            let Some(turn) = RawRoostTurn::from_roost_turns_item(item) else {
                                return FetchTurnsOutcome::ReadError;
                            };
                            found_in_batch.insert(turn.turn_id.clone(), turn);
                        }
                        Some("not_found" | "incomplete") => {
                            saw_missing_local = true;
                        }
                        _ => return FetchTurnsOutcome::ReadError,
                    }
                }
                for tid in &batch {
                    let lower = tid.to_ascii_lowercase();
                    if let Some(raw) = found_in_batch.remove(&lower) {
                        out.insert(lower, raw);
                    } else {
                        saw_missing_local = true;
                    }
                }
            }
            Err(err) => {
                let mapped = map_client_err(err);
                if batch.len() > 1
                    && matches!(
                        mapped.kind,
                        PortErrorKind::InvalidInput | PortErrorKind::Conflict
                    )
                {
                    let mid = batch.len() / 2;
                    let right = batch[mid..].to_vec();
                    let left = batch[..mid].to_vec();
                    stack.push(right);
                    stack.push(left);
                    continue;
                }
                return FetchTurnsOutcome::ReadError;
            }
        }
    }

    if saw_missing_local {
        FetchTurnsOutcome::MissingLocal
    } else {
        FetchTurnsOutcome::Complete(out)
    }
}

#[cfg(feature = "sqlite-store")]
fn retain_non_preserved_removals(
    all_links: &[TurnLinkRow],
    preserve_turn_ids: &HashSet<String>,
    verified_turn_ids: &HashSet<String>,
    suppressed: &HashSet<String>,
    remove_message_ids: &mut HashSet<String>,
    remove_primary_ids: &mut HashSet<String>,
    remove_turn_ids: &mut HashSet<String>,
) {
    let mut preserved_primary_ids: HashSet<String> = preserve_turn_ids.clone();
    let mut preserved_message_ids: HashSet<String> = HashSet::new();
    for link in all_links {
        let tid = link.turn_id.to_ascii_lowercase();
        let pid = link.primary_id.to_ascii_lowercase();
        if suppressed.contains(&tid) || suppressed.contains(&pid) {
            continue;
        }
        let preserve_link = preserve_turn_ids.contains(&pid)
            || (preserve_turn_ids.contains(&tid) && !verified_turn_ids.contains(&pid));
        if preserve_link {
            preserved_primary_ids.insert(pid);
            preserved_message_ids.insert(link.message_id.clone());
        }
    }
    remove_turn_ids.retain(|tid| {
        let lower = tid.to_ascii_lowercase();
        suppressed.contains(&lower) || !preserve_turn_ids.contains(&lower)
    });
    remove_primary_ids.retain(|pid| {
        let lower = pid.to_ascii_lowercase();
        suppressed.contains(&lower) || !preserved_primary_ids.contains(&lower)
    });
    remove_message_ids.retain(|mid| !preserved_message_ids.contains(mid));
}

#[cfg(feature = "sqlite-store")]
enum SessionSyncOutcome {
    UpToDate,
    Updated,
    Unsynced,
    FailedRetry,
}

async fn read_roost_event_cursor_if_exists(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    room_id: &str,
) -> Result<Option<u64>, ClientError> {
    let room = RoomKey::new(RoomKind::RoostStream, room_id.to_owned());
    match repo_client
        .raw_call(ClientRequest::RoostRead {
            namespace: workspace_id.0.clone(),
            room,
            query: RoostQuery::Changes,
        })
        .await
    {
        Ok(RpcResult::DocSnapshot { value, .. }) => {
            let parsed = json_from_wire_value(WireValue(value.0))
                .map_err(|err| ClientError::Rpc(RepoError::Protocol(err.message)))?;
            let data = parsed.get("data").unwrap_or(&parsed);
            let cursor = data
                .get("cursor")
                .and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
                .ok_or_else(|| {
                    ClientError::Rpc(RepoError::Protocol(
                        "roost changes response missing valid cursor".into(),
                    ))
                })?;
            Ok(Some(cursor))
        }
        Ok(_) => Err(ClientError::Rpc(RepoError::Protocol(
            "expected doc_snapshot for roost_read".into(),
        ))),
        Err(ClientError::Rpc(RepoError::RoomNotFound(_))) => Ok(None),
        Err(err) => Err(err),
    }
}

#[cfg(feature = "sqlite-store")]
#[allow(clippy::too_many_arguments)]
async fn sync_one_session_strict(
    state: &Arc<WorkspaceIndexState>,
    repo_client: &RepoClient,
    ns: &Namespace,
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    sid: &str,
    known_cursor: Option<u64>,
    session_time_hint: u64,
    now_ms: u64,
    expected_epoch: u64,
    encrypted: bool,
    local_owner_hex: Option<String>,
) -> SessionSyncOutcome {
    sync_one_session_strict_with_supp(
        state,
        repo_client,
        ns,
        data_dir,
        workspace_id,
        sid,
        known_cursor,
        session_time_hint,
        now_ms,
        expected_epoch,
        encrypted,
        local_owner_hex,
        None,
    )
    .await
}

#[cfg(feature = "sqlite-store")]
#[allow(clippy::too_many_arguments)]
async fn sync_one_session_strict_with_supp(
    state: &Arc<WorkspaceIndexState>,
    repo_client: &RepoClient,
    ns: &Namespace,
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    sid: &str,
    known_cursor: Option<u64>,
    session_time_hint: u64,
    now_ms: u64,
    expected_epoch: u64,
    encrypted: bool,
    local_owner_hex: Option<String>,
    mut supp_out: Option<&mut Option<IncrementalSuppUpdate>>,
) -> SessionSyncOutcome {
    if sid.is_empty() {
        return SessionSyncOutcome::Unsynced;
    }
    let start_gen = state.capture_session_gen();
    let parsed_sid = SessionId(sid.to_owned());
    let room_id = session_roost_id(workspace_id, &parsed_sid);
    // Avoid `RoostHandle::read` before confirming the room exists locally: it calls `CreateRoom`
    // unconditionally, which registers empty phantom rooms that `loro-repo-engine` then scans on
    // every workspace push.
    let stream_cursor = match read_roost_event_cursor_if_exists(repo_client, workspace_id, &room_id)
        .await
    {
        Ok(Some(c)) => c,
        Ok(None) => {
            if known_cursor.is_some()
                && sqlite_impl::delete_session_guarded_sync(state, data_dir, &workspace_id.0, sid)
                    .is_err()
            {
                return SessionSyncOutcome::FailedRetry;
            }
            return SessionSyncOutcome::Unsynced;
        }
        Err(_) => return SessionSyncOutcome::Unsynced,
    };
    if stream_cursor == 0 {
        if known_cursor.is_some()
            && sqlite_impl::delete_session_guarded_sync(state, data_dir, &workspace_id.0, sid)
                .is_err()
        {
            return SessionSyncOutcome::FailedRetry;
        }
        return SessionSyncOutcome::Unsynced;
    }
    if known_cursor == Some(stream_cursor) {
        return SessionSyncOutcome::UpToDate;
    }
    let roost = ns.roost(&room_id);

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
                        Ok(Ok(true)) => {
                            if let Some(slot) = supp_out.as_deref_mut() {
                                *slot = Some(IncrementalSuppUpdate::NoChange {
                                    prev_cursor,
                                    new_cursor,
                                });
                            }
                            SessionSyncOutcome::Updated
                        }
                        Ok(Ok(false)) => SessionSyncOutcome::UpToDate,
                        _ => SessionSyncOutcome::FailedRetry,
                    };
                }

                // Step 1: fetch changed turns strictly (distinguish missing local body from error).
                let mut fetched = match fetch_turns_strict(&roost, &changed_turn_ids).await {
                    FetchTurnsOutcome::Complete(map) => map,
                    FetchTurnsOutcome::MissingLocal => return SessionSyncOutcome::Unsynced,
                    FetchTurnsOutcome::ReadError => return SessionSyncOutcome::FailedRetry,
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

                let all_links: Vec<TurnLinkRow> =
                    direct_links.into_iter().chain(primary_links).collect();
                let mut remove_message_ids: HashSet<String> = HashSet::new();
                let mut remove_primary_ids: HashSet<String> = HashSet::new();
                let mut remove_turn_ids: HashSet<String> =
                    changed_turn_ids.iter().cloned().collect();
                let mut extra_fetch: Vec<String> = Vec::new();
                for link in &all_links {
                    remove_message_ids.insert(link.message_id.clone());
                    remove_primary_ids.insert(link.primary_id.clone());
                    remove_turn_ids.insert(link.turn_id.clone());
                    if !fetched.contains_key(&link.turn_id) {
                        extra_fetch.push(link.turn_id.clone());
                    }
                }
                if !extra_fetch.is_empty() {
                    extra_fetch.sort();
                    extra_fetch.dedup();
                    let extra = match fetch_turns_strict(&roost, &extra_fetch).await {
                        FetchTurnsOutcome::Complete(map) => map,
                        FetchTurnsOutcome::MissingLocal => return SessionSyncOutcome::Unsynced,
                        FetchTurnsOutcome::ReadError => return SessionSyncOutcome::FailedRetry,
                    };
                    fetched.extend(extra);
                }

                // Step 3: strictly check suppression (no unwrap_or_default!).
                let all_ids: Vec<String> = fetched.keys().cloned().collect();
                let Ok(suppressed) = next_suppressed(&roost, &all_ids).await else {
                    return SessionSyncOutcome::FailedRetry;
                };

                let mut unverified_turn_ids: HashSet<String> = HashSet::new();
                let mut verified_turn_ids: HashSet<String> = HashSet::new();
                let mut raw_turns: Vec<RawRoostTurn> = Vec::with_capacity(fetched.len());
                for t in fetched.into_values() {
                    let lower = t.turn_id.to_ascii_lowercase();
                    if encrypted && t.sealed && !(t.body_verified && t.hash_verified) {
                        // Retracted/suppressed turns must always be deleted even if unverified.
                        if !suppressed.contains(&lower) {
                            unverified_turn_ids.insert(lower);
                        }
                    } else {
                        verified_turn_ids.insert(lower);
                        raw_turns.push(t);
                    }
                }
                let has_unverified = !unverified_turn_ids.is_empty();
                raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
                let opts = RoostProjectionOptions {
                    encrypted,
                    local_owner_hex: local_owner_hex.clone(),
                    suppressed_turn_ids: suppressed.clone(),
                    authoritative_primary_by_business_id: None,
                };
                let (projected, superseded_ids) =
                    reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
                for sup in superseded_ids {
                    remove_turn_ids.insert(sup.to_ascii_lowercase());
                }
                if has_unverified {
                    retain_non_preserved_removals(
                        &all_links,
                        &unverified_turn_ids,
                        &verified_turn_ids,
                        &suppressed,
                        &mut remove_message_ids,
                        &mut remove_primary_ids,
                        &mut remove_turn_ids,
                    );
                }

                let mut entries = Vec::new();
                for p in &projected {
                    entries.extend(extract_searchable_entries(&p.entry));
                }
                let links = collect_turn_links(&projected);
                let supp_delta_entries = if supp_out.is_some() && !has_unverified {
                    projected
                        .iter()
                        .flat_map(|p| extract_supplemental_entries(&p.entry))
                        .collect::<Vec<_>>()
                } else {
                    Vec::new()
                };
                let rm_msgs: Vec<String> = remove_message_ids.into_iter().collect();
                let rm_prims: Vec<String> = remove_primary_ids.into_iter().collect();
                let rm_turns: Vec<String> = remove_turn_ids.into_iter().collect();
                let target_cursor = if has_unverified {
                    prev_cursor
                } else {
                    new_cursor
                };
                let supp_rm_msgs = if supp_out.is_some() && !has_unverified {
                    rm_msgs.clone()
                } else {
                    Vec::new()
                };
                let supp_rm_turns = if supp_out.is_some() && !has_unverified {
                    rm_turns.clone()
                } else {
                    Vec::new()
                };
                let supp_links = if supp_out.is_some() && !has_unverified {
                    links.clone()
                } else {
                    Vec::new()
                };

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
                        target_cursor,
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
                    Ok(Ok(true)) if has_unverified => SessionSyncOutcome::Unsynced,
                    Ok(Ok(true)) => {
                        if let Some(slot) = supp_out.as_deref_mut() {
                            *slot = Some(IncrementalSuppUpdate::Delta {
                                prev_cursor,
                                new_cursor,
                                remove_message_ids: supp_rm_msgs,
                                remove_turn_ids: supp_rm_turns,
                                entries: supp_delta_entries,
                                links: supp_links,
                            });
                        }
                        SessionSyncOutcome::Updated
                    }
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
    let fetched_map = match fetch_turns_strict(&roost, &turn_ids).await {
        FetchTurnsOutcome::Complete(map) => map,
        FetchTurnsOutcome::MissingLocal => return SessionSyncOutcome::Unsynced,
        FetchTurnsOutcome::ReadError => return SessionSyncOutcome::FailedRetry,
    };

    let mut unverified_turn_ids: HashSet<String> = HashSet::new();
    let mut verified_turn_ids: HashSet<String> = HashSet::new();
    let mut raw_turns: Vec<RawRoostTurn> = Vec::with_capacity(fetched_map.len());
    for t in fetched_map.into_values() {
        let lower = t.turn_id.to_ascii_lowercase();
        if encrypted && t.sealed && !(t.body_verified && t.hash_verified) {
            if !suppressed.contains(&lower) {
                unverified_turn_ids.insert(lower);
            }
        } else {
            verified_turn_ids.insert(lower);
            raw_turns.push(t);
        }
    }
    let has_unverified = !unverified_turn_ids.is_empty();
    raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    let opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids: suppressed.clone(),
        authoritative_primary_by_business_id: None,
    };
    let (projected, _) = reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
    let mut entries = Vec::new();
    for p in &projected {
        entries.extend(extract_searchable_entries(&p.entry));
    }
    let links = collect_turn_links(&projected);
    let headers_truncated = turn_ids.len() >= MAX_LOCAL_HEADERS_PER_SESSION;
    let supp_full_cache = if supp_out.is_some() && !has_unverified && !encrypted {
        Some(build_session_supplemental_from_projected(
            sid,
            stream_cursor,
            &projected,
            &links,
            headers_truncated,
        ))
    } else {
        None
    };
    let last_time = entries
        .iter()
        .map(|e| e.time_ms)
        .max()
        .unwrap_or(session_time_hint);

    let st = Arc::clone(state);
    let dir = data_dir.to_owned();
    let ws = workspace_id.0.clone();
    let s = sid.to_owned();
    if has_unverified {
        // Preserve only non-suppressed unverified turns' own rows while still deleting
        // retracted, edited, superseded, or dropped rows from other turns (and any
        // suppressed unverified turn itself). Keep `event_cursor` unadvanced.
        let (existing_links, existing_msg_ids) = {
            let st_q = Arc::clone(state);
            let dir_q = data_dir.to_owned();
            let ws_q = workspace_id.0.clone();
            let s_q = sid.to_owned();
            match tokio::task::spawn_blocking(move || {
                sqlite_impl::lookup_all_links_for_session(&st_q, &dir_q, &ws_q, &s_q)
            })
            .await
            {
                Ok(Ok(pair)) => pair,
                _ => return SessionSyncOutcome::FailedRetry,
            }
        };
        let mut remove_message_ids: HashSet<String> = existing_msg_ids.into_iter().collect();
        let mut remove_primary_ids: HashSet<String> = HashSet::new();
        let mut remove_turn_ids: HashSet<String> = HashSet::new();
        for link in &existing_links {
            remove_message_ids.insert(link.message_id.clone());
            remove_primary_ids.insert(link.primary_id.clone());
            remove_turn_ids.insert(link.turn_id.clone());
        }
        retain_non_preserved_removals(
            &existing_links,
            &unverified_turn_ids,
            &verified_turn_ids,
            &suppressed,
            &mut remove_message_ids,
            &mut remove_primary_ids,
            &mut remove_turn_ids,
        );
        let rm_msgs: Vec<String> = remove_message_ids.into_iter().collect();
        let rm_prims: Vec<String> = remove_primary_ids.into_iter().collect();
        let rm_turns: Vec<String> = remove_turn_ids.into_iter().collect();
        let keep_cursor = known_cursor.unwrap_or(0);
        return match tokio::task::spawn_blocking(move || {
            sqlite_impl::patch_session_turns_guarded(
                &st,
                &dir,
                &ws,
                &s,
                keep_cursor,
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
            Ok(Ok(true)) => SessionSyncOutcome::Unsynced,
            Ok(Ok(false)) => SessionSyncOutcome::UpToDate,
            _ => SessionSyncOutcome::FailedRetry,
        };
    }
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
        Ok(Ok(true)) => {
            if let (Some(slot), Some(cache)) = (supp_out.as_deref_mut(), supp_full_cache) {
                *slot = Some(IncrementalSuppUpdate::Full(cache));
            }
            SessionSyncOutcome::Updated
        }
        Ok(Ok(false)) => SessionSyncOutcome::UpToDate,
        _ => SessionSyncOutcome::FailedRetry,
    }
}

#[cfg(feature = "sqlite-store")]
async fn try_exit_worker(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    worker_id: u64,
    cancel: &CancellationToken,
) -> bool {
    let mut worker = state.worker.lock().await;
    let owns_slot = worker.as_ref().is_some_and(|w| w.id == worker_id);
    if owns_slot && !cancel.is_cancelled() {
        if state.can_write(data_dir, workspace_id, state.current_epoch())
            && state.snapshot.lock().is_some()
        {
            return false;
        }
        *worker = None;
        state.progress.lock().building = false;
    }
    #[cfg(test)]
    state.pass_done.notify_waiters();
    true
}

#[cfg(feature = "sqlite-store")]
async fn run_background_worker(
    state: Arc<WorkspaceIndexState>,
    data_dir: PathBuf,
    workspace_id: String,
    worker_id: u64,
    cancel: CancellationToken,
) {
    let ws = WorkspaceId(workspace_id.clone());
    let mut last_snap: Option<SyncSnapshot> = None;

    loop {
        if cancel.is_cancelled()
            || !state.can_write(&data_dir, &workspace_id, state.current_epoch())
        {
            if try_exit_worker(&state, &data_dir, &workspace_id, worker_id, &cancel).await {
                return;
            }
            continue;
        }
        let expected_epoch = state.current_epoch();

        let incoming = state.snapshot.lock().take();
        let (snap, target_ids, is_full_pass) = if let Some(new_snap) = incoming {
            let mut ordered_ids: Vec<String> = new_snap.allowed.iter().cloned().collect();
            ordered_ids.sort_by(|a, b| {
                new_snap
                    .session_times
                    .get(b)
                    .copied()
                    .unwrap_or(0)
                    .cmp(&new_snap.session_times.get(a).copied().unwrap_or(0))
                    .then_with(|| a.cmp(b))
            });
            let saved: &SyncSnapshot = last_snap.insert(new_snap);
            (saved, ordered_ids, true)
        } else {
            let (cursor_retry, pending_sids, retry_delay) = {
                let retry = state.retry.lock();
                let cursor_retry = retry.cursor_load_failures > 0 && !retry.cursor_load_exhausted;
                let pending_sids = retry.pending_session_ids();
                let retry_delay = retry.next_retry_delay();
                (cursor_retry, pending_sids, retry_delay)
            };
            if let Some(delay) = retry_delay
                && last_snap.is_some()
            {
                #[cfg(test)]
                state.pass_done.notify_waiters();
                tokio::select! {
                    () = cancel.cancelled() => {
                        if try_exit_worker(&state, &data_dir, &workspace_id, worker_id, &cancel).await {
                            return;
                        }
                        continue;
                    }
                    () = state.wake.notified() => continue,
                    () = tokio::time::sleep(delay) => {}
                }
                if state.snapshot.lock().is_some() {
                    continue;
                }
                let Some(saved) = last_snap.as_ref() else {
                    continue;
                };
                if cursor_retry {
                    let mut ordered_ids: Vec<String> = saved.allowed.iter().cloned().collect();
                    ordered_ids.sort_by(|a, b| {
                        saved
                            .session_times
                            .get(b)
                            .copied()
                            .unwrap_or(0)
                            .cmp(&saved.session_times.get(a).copied().unwrap_or(0))
                            .then_with(|| a.cmp(b))
                    });
                    (saved, ordered_ids, true)
                } else {
                    (saved, pending_sids, false)
                }
            } else {
                if try_exit_worker(&state, &data_dir, &workspace_id, worker_id, &cancel).await {
                    return;
                }
                continue;
            }
        };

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
                Ok(Ok(c)) => {
                    let mut retry = state.retry.lock();
                    retry.cursor_load_failures = 0;
                    retry.cursor_load_exhausted = false;
                    c
                }
                _ => {
                    let (pending, unsynced, exhausted) = {
                        let mut retry = state.retry.lock();
                        retry.cursor_load_failures = retry.cursor_load_failures.saturating_add(1);
                        if retry.cursor_load_failures >= MAX_RETRY_ATTEMPTS {
                            retry.cursor_load_exhausted = true;
                            (
                                retry.pending_count(),
                                retry.unsynced_count() + snap.allowed.len() as u64,
                                true,
                            )
                        } else {
                            (snap.allowed.len() as u64, retry.unsynced_count(), false)
                        }
                    };
                    {
                        let mut p = state.progress.lock();
                        p.building = false;
                        p.pending_sessions = pending;
                        p.unsynced_sessions = unsynced;
                    }
                    if exhausted
                        && try_exit_worker(&state, &data_dir, &workspace_id, worker_id, &cancel)
                            .await
                    {
                        return;
                    }
                    continue;
                }
            }
        };

        if is_full_pass {
            state
                .retry
                .lock()
                .sessions
                .retain(|sid, _| snap.allowed.contains(sid));
            state
                .retry
                .lock()
                .unsynced
                .retain(|sid| snap.allowed.contains(sid));
        }

        let total = target_ids.len() as u64;
        {
            let retry = state.retry.lock();
            let mut p = state.progress.lock();
            p.building = true;
            p.pending_sessions = total.max(retry.pending_count());
        }

        let mut updated = 0u64;
        let mut remaining = total;

        for sid in &target_ids {
            if cancel.is_cancelled() || !state.can_write(&data_dir, &workspace_id, expected_epoch) {
                break;
            }
            let outcome = sync_one_session_strict(
                &state,
                &snap.repo_client,
                &snap.ns,
                &data_dir,
                &ws,
                sid,
                known_cursors.get(sid).copied(),
                snap.session_times.get(sid).copied().unwrap_or(0),
                snap.now_ms,
                expected_epoch,
                snap.encrypted,
                snap.local_owner_hex.clone(),
            )
            .await;
            remaining = remaining.saturating_sub(1);
            if matches!(outcome, SessionSyncOutcome::Updated) {
                updated += 1;
            }
            let (pending, unsynced) = {
                let mut retry = state.retry.lock();
                retry.record_session_outcome(sid, &outcome);
                (remaining + retry.pending_count(), retry.unsynced_count())
            };
            {
                let mut p = state.progress.lock();
                p.pending_sessions = pending;
                p.unsynced_sessions = unsynced;
            }
            // Yield between sessions so foreground turns/opens stay responsive during initial indexing.
            tokio::task::yield_now().await;
        }

        let (pending, unsynced, has_retry) = {
            let retry = state.retry.lock();
            let pending = retry.pending_count();
            let unsynced = retry.unsynced_count();
            (pending, unsynced, retry.next_retry_delay().is_some())
        };
        {
            let mut p = state.progress.lock();
            p.building = false;
            p.pending_sessions = pending;
            p.unsynced_sessions = unsynced;
        }

        if updated > 0 || pending > 0 || unsynced > 0 {
            lody_telemetry::tracing::debug!(
                workspace_id = %workspace_id,
                updated_sessions = updated,
                unsynced_sessions = unsynced,
                pending_retries = pending,
                "roost background search index pass finished"
            );
        }

        if !has_retry && state.snapshot.lock().is_none() {
            if try_exit_worker(&state, &data_dir, &workspace_id, worker_id, &cancel).await {
                return;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Public module entrypoints
// ---------------------------------------------------------------------------

#[cfg(feature = "sqlite-store")]
#[allow(clippy::too_many_arguments)]
pub(super) async fn kick_background_sync_and_read_status(
    repo_client: &Arc<RepoClient>,
    ns: &Namespace,
    data_dir: &Path,
    workspace_id: &str,
    allowed: &HashSet<String>,
    session_times: &HashMap<String, u64>,
    now_ms: u64,
    encrypted: bool,
    local_owner_hex: Option<String>,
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
    state.retry.lock().reset_exhausted_for_new_kick();
    *state.snapshot.lock() = Some(SyncSnapshot {
        repo_client: Arc::clone(repo_client),
        ns: ns.clone(),
        allowed: allowed.clone(),
        session_times: session_times.clone(),
        now_ms,
        encrypted,
        local_owner_hex,
    });

    {
        let mut worker = state.worker.lock().await;
        let alive = worker.as_ref().is_some_and(|w| !w.join.is_finished());
        if !alive {
            let id = state.next_worker_id.fetch_add(1, Ordering::AcqRel);
            let cancel = CancellationToken::new();
            let st = Arc::clone(&state);
            let dir = data_dir.to_owned();
            let ws = workspace_id.to_owned();
            let c = cancel.clone();
            let join = tokio::spawn(run_background_worker(st, dir, ws, id, c));
            *worker = Some(WorkerHandle { id, cancel, join });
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

#[cfg(feature = "sqlite-store")]
pub(super) async fn read_session_event_cursor(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> Result<Option<u64>, ClientError> {
    let parsed_sid = SessionId(session_id.to_owned());
    let room_id = session_roost_id(workspace_id, &parsed_sid);
    read_roost_event_cursor_if_exists(repo_client, workspace_id, &room_id).await
}

#[cfg(feature = "sqlite-store")]
fn build_session_supplemental_from_projected(
    sid: &str,
    stream_cursor: u64,
    projected: &[lody_mobile_projection::roost_history::ProjectedRoostEntry],
    links: &[TurnLinkRow],
    initial_truncated: bool,
) -> SessionSupplementalCache {
    let mut entries = Vec::new();
    for p in projected {
        entries.extend(extract_supplemental_entries(&p.entry));
    }
    SessionSupplementalCache::from_entries(
        sid.to_owned(),
        stream_cursor,
        entries,
        links,
        initial_truncated,
    )
}

#[cfg(feature = "sqlite-store")]
async fn incremental_update_supplemental_strict(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    sid: &str,
    prev_cursor: u64,
    target_cursor: u64,
    local_owner_hex: Option<String>,
    seed_lookup: &impl Fn(&HashSet<String>) -> Vec<String>,
) -> Option<Result<IncrementalSuppUpdate, ()>> {
    let parsed_sid = SessionId(sid.to_owned());
    let room_id = session_roost_id(workspace_id, &parsed_sid);
    let roost = ns.roost(&room_id);
    match read_events_since(&roost, prev_cursor, target_cursor).await {
        EventsStep::CursorAheadOfStream => Some(Err(())),
        EventsStep::RetryLater => None,
        EventsStep::Advanced {
            new_cursor,
            changed_turn_ids,
        } => {
            if changed_turn_ids.is_empty() {
                return Some(Ok(IncrementalSuppUpdate::NoChange {
                    prev_cursor,
                    new_cursor,
                }));
            }
            let mut fetched = match fetch_turns_strict(&roost, &changed_turn_ids).await {
                FetchTurnsOutcome::Complete(map) => map,
                FetchTurnsOutcome::MissingLocal | FetchTurnsOutcome::ReadError => return None,
            };
            let mut ref_ids: HashSet<String> = changed_turn_ids.iter().cloned().collect();
            for raw in fetched.values() {
                for r in referenced_turn_ids_from_envelope(raw) {
                    if crate::rpc::roost_write::is_hex_bytes(&r, 16) {
                        ref_ids.insert(r);
                    }
                }
            }
            let mut extra_fetch = seed_lookup(&ref_ids);
            for rid in &ref_ids {
                if !fetched.contains_key(rid) {
                    extra_fetch.push(rid.clone());
                }
            }
            if !extra_fetch.is_empty() {
                extra_fetch.sort();
                extra_fetch.dedup();
                let extra = match fetch_turns_strict(&roost, &extra_fetch).await {
                    FetchTurnsOutcome::Complete(map) => map,
                    FetchTurnsOutcome::MissingLocal | FetchTurnsOutcome::ReadError => return None,
                };
                fetched.extend(extra);
            }
            let all_ids: Vec<String> = fetched.keys().cloned().collect();
            let suppressed = next_suppressed(&roost, &all_ids).await.ok()?;
            let mut raw_turns: Vec<RawRoostTurn> = fetched.into_values().collect();
            raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
            let opts = RoostProjectionOptions {
                encrypted: false,
                local_owner_hex,
                suppressed_turn_ids: suppressed,
                authoritative_primary_by_business_id: None,
            };
            let (projected, superseded_ids) =
                reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
            let mut remove_turn_ids: Vec<String> = ref_ids.into_iter().collect();
            for tid in &extra_fetch {
                remove_turn_ids.push(tid.clone());
            }
            for sup in superseded_ids {
                remove_turn_ids.push(sup.to_ascii_lowercase());
            }
            let mut entries = Vec::new();
            for p in &projected {
                entries.extend(extract_supplemental_entries(&p.entry));
            }
            let links = collect_turn_links(&projected);
            Some(Ok(IncrementalSuppUpdate::Delta {
                prev_cursor,
                new_cursor,
                remove_message_ids: Vec::new(),
                remove_turn_ids,
                entries,
                links,
            }))
        }
    }
}

#[cfg(feature = "sqlite-store")]
async fn build_session_supplemental_strict(
    repo_client: &RepoClient,
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    sid: &str,
    local_owner_hex: Option<String>,
) -> Option<SessionSupplementalCache> {
    let parsed_sid = SessionId(sid.to_owned());
    let room_id = session_roost_id(workspace_id, &parsed_sid);
    let stream_cursor = read_roost_event_cursor_if_exists(repo_client, workspace_id, &room_id)
        .await
        .ok()
        .flatten()?;
    if stream_cursor == 0 {
        return Some(SessionSupplementalCache::new(sid.to_owned(), 0, false));
    }
    let roost = ns.roost(&room_id);
    let mut turn_ids = Vec::new();
    let mut seen = HashSet::new();
    let mut before: Option<String> = None;
    let mut truncated = false;
    while turn_ids.len() < MAX_LOCAL_HEADERS_PER_SESSION {
        let snap = roost
            .read(
                RoostQuery::Headers {
                    before: before.clone(),
                    after: None,
                    limit: HEADER_BATCH_LIMIT,
                },
                ReadMode::LocalOnly,
            )
            .await
            .ok()?;
        let parsed = json_from_wire_value(WireValue(snap)).ok()?;
        let root = parsed.get("data").unwrap_or(&parsed);
        let headers = root.get("headers").and_then(Value::as_array)?;
        if headers.is_empty() {
            break;
        }
        let mut last_tid: Option<String> = None;
        let mut added = 0usize;
        for h in headers {
            let raw_tid = h
                .pointer("/header/turn_id")
                .or_else(|| h.get("turn_id"))
                .and_then(Value::as_str)?;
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
        if turn_ids.len() >= MAX_LOCAL_HEADERS_PER_SESSION {
            truncated = true;
            break;
        }
        before = last_tid;
    }
    let suppressed = next_suppressed(&roost, &turn_ids).await.ok()?;
    let fetched_map = match fetch_turns_strict(&roost, &turn_ids).await {
        FetchTurnsOutcome::Complete(map) => map,
        FetchTurnsOutcome::MissingLocal | FetchTurnsOutcome::ReadError => return None,
    };
    let mut raw_turns: Vec<RawRoostTurn> = fetched_map.into_values().collect();
    raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    let opts = RoostProjectionOptions {
        encrypted: false,
        local_owner_hex,
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: None,
    };
    let (projected, _) = reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
    let links = collect_turn_links(&projected);
    Some(build_session_supplemental_from_projected(
        sid,
        stream_cursor,
        &projected,
        &links,
        truncated,
    ))
}

#[cfg(feature = "sqlite-store")]
struct SingleSessionInflightGuard {
    state: Arc<WorkspaceIndexState>,
    session_id: String,
}

#[cfg(feature = "sqlite-store")]
impl Drop for SingleSessionInflightGuard {
    fn drop(&mut self) {
        self.state
            .single_session_inflight
            .lock()
            .remove(&self.session_id);
    }
}

/// Schedules a single-session background refresh (SQLite incremental sync +
/// ephemeral in-memory `thought`/`bot_message` cache) without scanning the
/// whole workspace. Deduplicated per session id with a `Drop` guard so task
/// cancellation or panics never permanently wedge a session.
#[cfg(feature = "sqlite-store")]
#[allow(clippy::too_many_arguments)]
pub(super) fn kick_single_session_sync(
    repo_client: &Arc<RepoClient>,
    ns: &Namespace,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
    target_cursor: u64,
    now_ms: u64,
    local_owner_hex: Option<String>,
) {
    let state = workspace_state(data_dir, workspace_id);
    if !search_enabled_on_disk(data_dir) || pending_drop_path(data_dir, workspace_id).exists() {
        return;
    }
    {
        let mut inflight = state.single_session_inflight.lock();
        if !inflight.insert(session_id.to_owned()) {
            return;
        }
    }
    let inflight_guard = SingleSessionInflightGuard {
        state: Arc::clone(&state),
        session_id: session_id.to_owned(),
    };
    let expected_epoch = state.current_epoch();
    let start_gen = state.capture_session_gen();
    let repo = Arc::clone(repo_client);
    let ns_clone = ns.clone();
    let dir = data_dir.to_owned();
    let ws = WorkspaceId(workspace_id.to_owned());
    let sid = session_id.to_owned();
    tokio::spawn(async move {
        let _inflight_guard = inflight_guard;
        let st_read = Arc::clone(&state);
        let dir_read = dir.clone();
        let ws_read = ws.0.clone();
        let sid_read = sid.clone();
        let known_cursor = match tokio::task::spawn_blocking(move || {
            sqlite_impl::read_session_event_cursor_sync(&st_read, &dir_read, &ws_read, &sid_read)
        })
        .await
        {
            Ok(Ok(cur)) => cur,
            _ => return,
        };
        let mut supp_applied = false;
        if known_cursor.is_none_or(|cur| cur < target_cursor) {
            let mut supp_update: Option<IncrementalSuppUpdate> = None;
            let _ = sync_one_session_strict_with_supp(
                &state,
                &repo,
                &ns_clone,
                &dir,
                &ws,
                &sid,
                known_cursor,
                now_ms,
                now_ms,
                expected_epoch,
                false,
                local_owner_hex.clone(),
                Some(&mut supp_update),
            )
            .await;
            if let Some(update) = supp_update {
                supp_applied = state.apply_supplemental_update_guarded(
                    &dir,
                    &ws.0,
                    &sid,
                    expected_epoch,
                    start_gen,
                    update,
                );
            }
        }
        let cached_cursor = {
            let guard = state.supplemental_cache.lock();
            guard.as_ref().and_then(|cache| {
                (cache.session_id == sid && !cache.truncated).then_some(cache.event_cursor)
            })
        };
        let needs_supp = !supp_applied && cached_cursor != Some(target_cursor);
        if needs_supp && state.can_write(&dir, &ws.0, expected_epoch) {
            let mut need_full = true;
            if let Some(prev_cursor) = cached_cursor.filter(|&c| c > 0 && c < target_cursor) {
                let st_lookup = Arc::clone(&state);
                let sid_lookup = sid.clone();
                let res = incremental_update_supplemental_strict(
                    &ns_clone,
                    &ws,
                    &sid,
                    prev_cursor,
                    target_cursor,
                    local_owner_hex.clone(),
                    &|seed| {
                        let guard = st_lookup.supplemental_cache.lock();
                        match guard.as_ref() {
                            Some(c) if c.session_id == sid_lookup => c.linked_turn_ids(seed),
                            _ => Vec::new(),
                        }
                    },
                )
                .await;
                match res {
                    Some(Ok(update)) => {
                        if state.apply_supplemental_update_guarded(
                            &dir,
                            &ws.0,
                            &sid,
                            expected_epoch,
                            start_gen,
                            update,
                        ) {
                            need_full = false;
                        }
                    }
                    Some(Err(())) => {
                        // Cursor ahead of stream; rebuild once below.
                    }
                    None => {
                        // Transient read failure; retry on next poll instead of full rebuild.
                        need_full = false;
                    }
                }
            }
            if need_full
                && state.can_write(&dir, &ws.0, expected_epoch)
                && let Some(cache) =
                    build_session_supplemental_strict(&repo, &ns_clone, &ws, &sid, local_owner_hex)
                        .await
            {
                let _ = state.store_supplemental_cache_guarded(
                    &dir,
                    &ws.0,
                    expected_epoch,
                    start_gen,
                    cache,
                );
            }
        }
    });
}

#[cfg(feature = "sqlite-store")]
pub(super) async fn query_roost_session_messages(
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
    query: &str,
    max_matches: usize,
    current_event_cursor: Option<u64>,
) -> PortResult<RoostSessionSearchResult> {
    let state = workspace_state(data_dir, workspace_id);
    let dir = data_dir.to_owned();
    let ws = workspace_id.to_owned();
    let sid = session_id.to_owned();
    let q = query.to_owned();
    tokio::task::spawn_blocking(move || {
        sqlite_impl::query_session_sync(
            &state,
            &dir,
            &ws,
            &sid,
            &q,
            max_matches,
            current_event_cursor,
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
    *state.supplemental_cache.lock() = None;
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
    *state.supplemental_cache.lock() = None;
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
            *st.retry.lock() = RetryTracker::default();
            let mut p = st.progress.lock();
            p.building = false;
            p.pending_sessions = 0;
            p.unsynced_sessions = 0;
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
#[allow(clippy::too_many_arguments)]
pub(super) async fn kick_background_sync_and_read_status(
    _repo_client: &Arc<RepoClient>,
    _ns: &Namespace,
    _data_dir: &Path,
    _workspace_id: &str,
    allowed: &HashSet<String>,
    _session_times: &HashMap<String, u64>,
    _now_ms: u64,
    _encrypted: bool,
    _local_owner_hex: Option<String>,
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
pub(super) async fn read_session_event_cursor(
    _repo_client: &RepoClient,
    _workspace_id: &WorkspaceId,
    _session_id: &str,
) -> Result<Option<u64>, ClientError> {
    Ok(None)
}

#[cfg(not(feature = "sqlite-store"))]
#[allow(clippy::too_many_arguments)]
pub(super) fn kick_single_session_sync(
    _repo_client: &Arc<RepoClient>,
    _ns: &Namespace,
    _data_dir: &Path,
    _workspace_id: &str,
    _session_id: &str,
    _target_cursor: u64,
    _now_ms: u64,
    _local_owner_hex: Option<String>,
) {
}

#[cfg(not(feature = "sqlite-store"))]
pub(super) async fn query_roost_session_messages(
    _data_dir: &Path,
    _workspace_id: &str,
    _session_id: &str,
    _query: &str,
    _max_matches: usize,
    _current_event_cursor: Option<u64>,
) -> PortResult<RoostSessionSearchResult> {
    Ok(RoostSessionSearchResult {
        state: RoostSessionSearchState::Indexing,
        matches: Vec::new(),
        truncated: false,
        indexed_cursor: None,
        supplemental_cursor: None,
    })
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

#[cfg(all(test, feature = "sqlite-store"))]
#[path = "roost_search_index_tests.rs"]
mod tests;
