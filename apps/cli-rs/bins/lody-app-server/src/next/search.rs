//! Bounded in-session search for Lody Next (`nextSearch`).
//!
//! Scans authorized local plaintext Roost windows incrementally via
//! `DesktopWindow::next_roost_search_window`, projects visible messages through
//! `super::message`, caps body streaming per message, and emits versioned cursors
//! tied to session, query hash, direction, and revision. Never writes a secondary DB.

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;

use std::collections::HashSet;
use std::future::Future;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use lody_app_protocol::next::{Error, Message, RowDetail, SessionId};
#[cfg(test)]
use lody_app_protocol::next::{Position, TurnId};
use lody_client::desktop_workspace::NextRoostPage;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::{Host, message, port};

const MAX_QUERY_BYTES: usize = 256;
const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 50;
const DEFAULT_MAX_WINDOWS: usize = 4;
const MAX_WINDOWS: usize = 8;
const DEFAULT_BYTE_BUDGET: usize = 32 * 1024;
const MIN_BYTE_BUDGET: usize = 256;
const MAX_BYTE_BUDGET: usize = 32 * 1024;
const WINDOW_FETCH_LIMIT: usize = 48;
const MAX_SEARCH_BODY_BYTES_PER_MESSAGE: usize = 128 * 1024;
const SNIPPET_BEFORE_CHARS: usize = 60;
const SNIPPET_MAX_CHARS: usize = 240;
const CURSOR_PREFIX: &str = "s1:";
const CURSOR_VERSION: u8 = 1;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchRequest {
    session_id: SessionId,
    query: String,
    reverse: Option<bool>,
    limit: Option<usize>,
    cursor: Option<String>,
    max_windows: Option<usize>,
    byte_budget: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CursorState {
    v: u8,
    sid: String,
    q: String,
    rev: u64,
    dir: String,
    key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SearchHit {
    pub(super) message_id: String,
    pub(super) role: String,
    pub(super) turn_id: Option<String>,
    pub(super) anchor_key: String,
    pub(super) version: u32,
    pub(super) snippet: String,
    pub(super) match_start: usize,
    pub(super) match_end: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SearchResponse {
    pub(super) hits: Vec<SearchHit>,
    pub(super) revision: u64,
    pub(super) next_cursor: Option<String>,
    pub(super) has_more: bool,
    pub(super) partial: bool,
    pub(super) scanned_windows: usize,
    pub(super) scanned_entries: usize,
    pub(super) empty_page: bool,
}

/// Builds the jump position accepted by `locate_history_frame` (`Position::Anchor`).
#[cfg(test)]
pub(super) fn jump_position(hit: &SearchHit) -> Position {
    Position::Anchor(TurnId(hit.message_id.clone()))
}

fn short_hash(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let mut out = String::with_capacity(16);
    for byte in digest.iter().take(8) {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn is_lower_hex_turn_id(raw: &str) -> bool {
    raw.len() == 32 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn encode_cursor(state: &CursorState) -> Result<String, Error> {
    let raw = serde_json::to_vec(state).map_err(|_| Error::InvalidRequest)?;
    Ok(format!("{CURSOR_PREFIX}{}", URL_SAFE_NO_PAD.encode(raw)))
}

fn parse_cursor(
    token: &str,
    expected_sid_hash: &str,
    expected_query_hash: &str,
    expected_reverse: bool,
) -> Result<CursorState, Error> {
    let encoded = token
        .strip_prefix(CURSOR_PREFIX)
        .ok_or(Error::InvalidRequest)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| Error::InvalidRequest)?;
    let state: CursorState = serde_json::from_slice(&bytes).map_err(|_| Error::InvalidRequest)?;
    let expected_dir = if expected_reverse { "r" } else { "f" };
    if state.v != CURSOR_VERSION
        || state.sid != expected_sid_hash
        || state.q != expected_query_hash
        || state.dir != expected_dir
        || !is_lower_hex_turn_id(&state.key)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(state)
}

fn normalize_query(raw: &str) -> Result<String, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_QUERY_BYTES || trimmed.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed.to_lowercase())
}

/// Case-insensitive substring search returning exact UTF-8 byte offsets in `haystack`.
fn find_case_insensitive_span(haystack: &str, needle_chars: &[char]) -> Option<(usize, usize)> {
    if needle_chars.is_empty() {
        return None;
    }
    for (start, _) in haystack.char_indices() {
        let Some(tail) = haystack.get(start..) else {
            continue;
        };
        let mut target_idx = 0usize;
        let mut matched_end = start;
        for (rel_idx, ch) in tail.char_indices() {
            let char_end = start + rel_idx + ch.len_utf8();
            let mut matched_char = true;
            for lower in ch.to_lowercase() {
                if needle_chars.get(target_idx) != Some(&lower) {
                    matched_char = false;
                    break;
                }
                target_idx += 1;
                if target_idx == needle_chars.len() {
                    matched_end = char_end;
                    break;
                }
            }
            if !matched_char {
                break;
            }
            if target_idx == needle_chars.len() {
                return Some((start, matched_end));
            }
        }
    }
    None
}

fn extract_snippet(text: &str, match_start: usize, match_end: usize) -> (String, usize, usize) {
    let safe_start = text.floor_char_boundary(match_start);
    let safe_end = text.floor_char_boundary(match_end);
    let prefix_chars: Vec<usize> = text
        .get(..safe_start)
        .unwrap_or("")
        .char_indices()
        .map(|(i, _)| i)
        .collect();
    let snippet_start = if prefix_chars.len() > SNIPPET_BEFORE_CHARS {
        prefix_chars
            .get(prefix_chars.len() - SNIPPET_BEFORE_CHARS)
            .copied()
            .unwrap_or(0)
    } else {
        0
    };
    let snippet_end = text
        .get(snippet_start..)
        .and_then(|s| s.char_indices().nth(SNIPPET_MAX_CHARS))
        .map(|(rel, _)| snippet_start.saturating_add(rel))
        .unwrap_or(text.len())
        .max(safe_end.min(text.len()));
    let snippet = text
        .get(snippet_start..snippet_end)
        .unwrap_or("")
        .to_string();
    let rel_start = safe_start.saturating_sub(snippet_start);
    let rel_end = safe_end.saturating_sub(snippet_start).min(snippet.len());
    (snippet, rel_start, rel_end)
}

fn truncate_hit_to_budget(hit: &mut SearchHit, max_bytes: usize) {
    let mut overhead = serde_json::to_vec(hit).map(|v| v.len()).unwrap_or(0);
    if overhead <= max_bytes {
        return;
    }
    while overhead > max_bytes && !hit.snippet.is_empty() {
        let mut end = hit.snippet.len().saturating_sub(hit.snippet.len() / 4 + 1);
        while end > 0 && !hit.snippet.is_char_boundary(end) {
            end -= 1;
        }
        if end == 0 {
            hit.snippet.clear();
            hit.match_start = 0;
            hit.match_end = 0;
            break;
        }
        hit.snippet.truncate(end);
        hit.match_start = hit.match_start.min(hit.snippet.len());
        hit.match_end = hit.match_end.min(hit.snippet.len()).max(hit.match_start);
        overhead = serde_json::to_vec(hit).map(|v| v.len()).unwrap_or(0);
    }
}

fn estimated_hit_bytes(hit: &SearchHit) -> usize {
    serde_json::to_vec(hit)
        .map(|v| v.len() + 1)
        .unwrap_or(hit.snippet.len() + 128)
}

fn scan_message_match(
    entry: &Value,
    msg: &Message,
    needle_chars: &[char],
    overlap_bytes: usize,
) -> Result<Option<(String, usize, usize)>, Error> {
    if let Some((s, e)) = find_case_insensitive_span(&msg.body, needle_chars) {
        return Ok(Some(extract_snippet(&msg.body, s, e)));
    }
    let truncated = matches!(
        msg.detail,
        Some(RowDetail::Message {
            truncated: true,
            ..
        })
    );
    if !truncated {
        return Ok(None);
    }

    let mut offset = msg.body.len();
    let mut tail_carry = trailing_char_slice(&msg.body, overlap_bytes).to_string();
    while offset < MAX_SEARCH_BODY_BYTES_PER_MESSAGE {
        let Ok(offset_u32) = u32::try_from(offset) else {
            break;
        };
        let (chunk, more) = message::body_chunk(entry, &msg.id.0, offset_u32, msg.version)?;
        if chunk.is_empty() {
            break;
        }
        let mut combined = String::with_capacity(tail_carry.len() + chunk.len());
        combined.push_str(&tail_carry);
        combined.push_str(&chunk);
        if let Some((s, e)) = find_case_insensitive_span(&combined, needle_chars) {
            return Ok(Some(extract_snippet(&combined, s, e)));
        }
        offset = offset.saturating_add(chunk.len());
        tail_carry = trailing_char_slice(&combined, overlap_bytes).to_string();
        if !more {
            break;
        }
    }
    Ok(None)
}

fn trailing_char_slice(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let start = text.ceil_char_boundary(text.len().saturating_sub(max_bytes));
    text.get(start..).unwrap_or("")
}

struct SearchConfig {
    sid_hash: String,
    q_hash: String,
    needle_chars: Vec<char>,
    overlap_bytes: usize,
    reverse: bool,
    limit: usize,
    max_windows: usize,
    byte_budget: usize,
    initial_boundary: Option<String>,
    expected_revision: Option<u64>,
}

async fn execute_bounded_search<F, Fut>(
    cfg: SearchConfig,
    mut fetch_window: F,
) -> Result<SearchResponse, Error>
where
    F: FnMut(Option<String>, usize, Option<u64>) -> Fut,
    Fut: Future<Output = Result<NextRoostPage, Error>>,
{
    let mut hits: Vec<SearchHit> = Vec::new();
    let mut used_bytes = 0usize;
    let mut seen_keys: HashSet<String> = HashSet::new();
    if let Some(ref init_key) = cfg.initial_boundary {
        seen_keys.insert(init_key.clone());
    }
    let mut boundary = cfg.initial_boundary;
    let mut revision = cfg.expected_revision;
    let mut partial = false;
    let mut has_more = false;
    let mut scanned_windows = 0usize;
    let mut scanned_entries = 0usize;
    let mut committed_cursor_key: Option<String> = None;
    let mut last_scanned_key: Option<String> = None;
    let mut deferred_key = false;

    for _ in 0..cfg.max_windows {
        let page = fetch_window(boundary.clone(), WINDOW_FETCH_LIMIT, revision).await?;
        if let Some(expected_rev) = revision
            && page.revision != expected_rev
        {
            return Err(Error::Stale);
        }
        revision = Some(page.revision);
        scanned_windows += 1;
        scanned_entries = scanned_entries.saturating_add(page.entries.len());
        if page.partial {
            partial = true;
        }

        let mut prev_key: Option<String> = boundary.clone();
        for row in page.entries {
            if !seen_keys.insert(row.key.clone()) {
                continue;
            }
            last_scanned_key = Some(row.key.clone());

            let Some(entry) = row.entry.as_ref() else {
                partial = true;
                committed_cursor_key = Some(row.key.clone());
                prev_key = Some(row.key);
                continue;
            };

            let mut projected = message::project(entry);
            if cfg.reverse {
                projected.reverse();
            }

            let mut key_hits: Vec<SearchHit> = Vec::new();
            let mut key_bytes = 0usize;
            for msg in projected {
                let (role, turn_id) = match &msg.detail {
                    Some(RowDetail::Message { role, turn_id, .. }) => {
                        (role.clone(), turn_id.clone())
                    }
                    _ => continue,
                };
                if let Some((snippet, match_start, match_end)) =
                    scan_message_match(entry, &msg, &cfg.needle_chars, cfg.overlap_bytes)?
                {
                    let hit = SearchHit {
                        message_id: msg.id.0,
                        role,
                        turn_id,
                        anchor_key: row.key.clone(),
                        version: msg.version.0,
                        snippet,
                        match_start,
                        match_end,
                    };
                    key_bytes = key_bytes.saturating_add(estimated_hit_bytes(&hit));
                    key_hits.push(hit);
                }
            }

            if key_hits.is_empty() {
                committed_cursor_key = Some(row.key.clone());
                prev_key = Some(row.key);
                continue;
            }

            let fits_count = hits.len().saturating_add(key_hits.len()) <= cfg.limit;
            let fits_bytes = used_bytes.saturating_add(key_bytes) <= cfg.byte_budget;
            if fits_count && fits_bytes {
                used_bytes = used_bytes.saturating_add(key_bytes);
                hits.extend(key_hits);
                committed_cursor_key = Some(row.key.clone());
                prev_key = Some(row.key);
                continue;
            }

            // Never split a physical key across a cursor boundary unless the single key
            // itself cannot fit into an empty response page.
            if hits.is_empty() {
                let per_hit_budget =
                    (cfg.byte_budget / key_hits.len().min(cfg.limit).max(1)).max(64);
                for mut hit in key_hits.into_iter().take(cfg.limit) {
                    truncate_hit_to_budget(&mut hit, per_hit_budget);
                    used_bytes = used_bytes.saturating_add(estimated_hit_bytes(&hit));
                    hits.push(hit);
                }
                committed_cursor_key = Some(row.key.clone());
                partial = true;
            } else {
                // Stop before this key so the next call re-reads it cleanly via `prev_key`.
                committed_cursor_key = prev_key;
                deferred_key = true;
            }
            has_more = true;
            break;
        }

        if has_more {
            break;
        }
        if !page.more {
            has_more = false;
            break;
        }
        match page.continuation {
            Some(next_key) if Some(next_key.as_str()) != boundary.as_deref() => {
                last_scanned_key = Some(next_key.clone());
                committed_cursor_key = Some(next_key.clone());
                boundary = Some(next_key);
                has_more = true;
            }
            _ => {
                partial = true;
                has_more = false;
                break;
            }
        }
    }

    let empty_page = hits.is_empty() && has_more;
    if empty_page {
        partial = true;
    }
    let final_rev = revision.unwrap_or(0);
    let next_cursor = if has_more {
        let cursor_key = if deferred_key {
            committed_cursor_key.or(last_scanned_key)
        } else {
            last_scanned_key.or(committed_cursor_key)
        };
        match cursor_key {
            Some(key) if is_lower_hex_turn_id(&key) => Some(encode_cursor(&CursorState {
                v: CURSOR_VERSION,
                sid: cfg.sid_hash,
                q: cfg.q_hash,
                rev: final_rev,
                dir: if cfg.reverse { "r" } else { "f" }.to_string(),
                key,
            })?),
            _ => {
                has_more = false;
                None
            }
        }
    } else {
        None
    };

    Ok(SearchResponse {
        hits,
        revision: final_rev,
        next_cursor,
        has_more,
        partial,
        scanned_windows,
        scanned_entries,
        empty_page,
    })
}

impl Host {
    /// Bounded in-session search handler for `nextSearch`.
    ///
    /// Reuses existing local plaintext owner authorization (`verify` +
    /// `DesktopWindow::next_roost_search_window`) and never writes a plaintext sidecar index.
    pub(super) async fn search(&self, data: Value) -> Result<Value, Error> {
        let req: SearchRequest = serde_json::from_value(data).map_err(|_| Error::InvalidRequest)?;
        let normalized = normalize_query(&req.query)?;
        let reverse = req.reverse.unwrap_or(true);
        let limit = req.limit.unwrap_or(DEFAULT_LIMIT);
        let max_windows = req.max_windows.unwrap_or(DEFAULT_MAX_WINDOWS);
        let byte_budget = req.byte_budget.unwrap_or(DEFAULT_BYTE_BUDGET);
        if limit == 0
            || limit > MAX_LIMIT
            || max_windows == 0
            || max_windows > MAX_WINDOWS
            || !(MIN_BYTE_BUDGET..=MAX_BYTE_BUDGET).contains(&byte_budget)
        {
            return Err(Error::InvalidRequest);
        }

        let sid_hash = short_hash(&req.session_id.0);
        let q_hash = short_hash(&normalized);
        let parsed_cursor = match req.cursor.as_deref() {
            Some(tok) => Some(parse_cursor(tok, &sid_hash, &q_hash, reverse)?),
            None => None,
        };

        self.verify().await?;

        let cfg = SearchConfig {
            sid_hash,
            q_hash,
            overlap_bytes: normalized.len().saturating_mul(4),
            needle_chars: normalized.chars().collect(),
            reverse,
            limit,
            max_windows,
            byte_budget,
            initial_boundary: parsed_cursor.as_ref().map(|c| c.key.clone()),
            expected_revision: parsed_cursor.as_ref().map(|c| c.rev),
        };

        let window = &self.window;
        let ws = &self.owner.ws;
        let sid = &req.session_id;
        let response =
            execute_bounded_search(cfg, |boundary, win_limit, expected_rev| async move {
                window
                    .next_roost_search_window(
                        ws,
                        sid,
                        reverse,
                        boundary.as_deref(),
                        win_limit,
                        expected_rev,
                    )
                    .await
                    .map_err(port)
            })
            .await?;

        self.verify().await?;
        Ok(json!(response))
    }
}
