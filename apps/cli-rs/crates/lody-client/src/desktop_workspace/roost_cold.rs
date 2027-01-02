//! Bounded, read-only cold first-screen tail read for authorized
//! Roost sessions when no usable MC index exists (`LODY_NEXT=1`).
//!
//! Safety invariants and limits:
//! - Serves only the initial tail page (`reverse == true && boundary.is_none()`).
//!   Non-tail pagination requires a ready MC index (enforced by `roost_next.rs`).
//! - Uses `ReadMode::LocalOnly` exclusively and never mutates indexes or triggers
//!   catch-up; always returns `partial: true` (display-only, never write authority).
//! - Reuses `lody_mobile_projection::roost_history` for `state:*` patches,
//!   `permission_response`, `supersession`, deduplication, sealed-integrity checks,
//!   `__proto__` rejection, and legacy `HistoryTurnRecord` expansion.
//! - Known cold limits: a `state:*` patch, `supersession`, or newer duplicate
//!   `businessId` located outside the fetched tail window (capped at 512 raw rows)
//!   cannot be observed until an explicit indexed operation catches up.

use std::collections::{HashMap, HashSet};

use lody_mobile_projection::roost_history::{
    ProjectedRoostEntry, RawRoostTurn, RoostProjectionOptions,
    reconstruct_roost_entries_detailed_with_options,
};
use lody_ports::{PortError, PortErrorKind};
use loro_repo_client::loro_repo_types::{RepoError, RoostQuery, WireValue};
use loro_repo_client::{ClientError, ReadMode, RoostHandle};
use serde_json::Value;

use super::projection::{SESSION_HISTORY_READ_MAX_PAGE, invalid_input};
use super::{NextPrimary, NextRoostPage};
use crate::error::map_client_err;
use crate::owed_dispatch::next_hidden_suppressed;
use crate::rooms::json_from_wire_value;
use crate::roost_index_client::read_roost_event_cursor;
use crate::session_sync_roost::{MAX_ROOST_RAW_BATCH, RoostReadError, fetch_roost_turns_batch};

const COLD_HEADER_MIN_BATCH: usize = 32;
const COLD_HEADER_MAX_BATCH: usize = 128;
const COLD_MAX_SCANNED: usize = 512;

fn internal_err(msg: impl Into<String>) -> RoostReadError {
    RoostReadError::Port(PortError::new(PortErrorKind::Internal, msg.into()))
}

fn is_hex_turn_id(raw: &str) -> bool {
    raw.len() == 32 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

type ParsedHeadersPage = (Vec<String>, HashMap<String, String>, bool);

fn parse_headers_page(
    root: &Value,
    request_cursor: Option<&str>,
    seen_turn_ids: &mut HashSet<String>,
    round_limit: usize,
) -> Result<ParsedHeadersPage, RoostReadError> {
    let headers = root
        .get("headers")
        .and_then(Value::as_array)
        .ok_or_else(|| internal_err("roost headers response missing headers array"))?;

    let mut page_ids = Vec::with_capacity(headers.len());
    let mut owners = HashMap::new();
    for h in headers {
        let raw_tid = h
            .pointer("/header/turn_id")
            .or_else(|| h.get("turn_id"))
            .and_then(Value::as_str)
            .ok_or_else(|| internal_err("malformed roost header turn_id"))?;
        if !is_hex_turn_id(raw_tid) {
            return Err(internal_err(format!(
                "invalid roost header turn_id: {raw_tid}"
            )));
        }
        let tid = raw_tid.to_ascii_lowercase();
        if request_cursor == Some(tid.as_str()) {
            return Err(internal_err(
                "roost header pagination violated exclusive cursor boundary",
            ));
        }
        if !seen_turn_ids.insert(tid.clone()) {
            return Err(internal_err("roost header pagination made no progress"));
        }
        if let Some(owner) = h
            .pointer("/header/owner")
            .or_else(|| h.get("owner"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            owners.insert(tid.clone(), owner.to_ascii_lowercase());
        }
        page_ids.push(tid);
    }

    let raw_has_more = root
        .get("has_more")
        .and_then(Value::as_bool)
        .unwrap_or(page_ids.len() >= round_limit);
    Ok((page_ids, owners, raw_has_more))
}

fn project_tail(
    turns: &mut [RawRoostTurn],
    suppressed: &HashSet<String>,
    encrypted: bool,
) -> Vec<ProjectedRoostEntry> {
    turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    let opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: None,
        suppressed_turn_ids: suppressed.clone(),
        authoritative_primary_by_business_id: None,
    };
    reconstruct_roost_entries_detailed_with_options(turns, &opts).0
}

/// Point-reads one primary Roost turn by its 32-hex storage key without
/// touching or catching up any secondary index.
pub(super) async fn read_cold_turn_by_key(
    roost: &RoostHandle,
    key: &str,
    encrypted: bool,
    local_owner_hex: Option<&str>,
) -> Result<Option<Value>, RoostReadError> {
    if !is_hex_turn_id(key) {
        return Err(invalid_input("invalid roost key").into());
    }
    let tid = key.to_ascii_lowercase();
    let suppressed = next_hidden_suppressed(
        roost,
        std::slice::from_ref(&tid),
        &HashMap::new(),
        local_owner_hex,
    )
    .await?;
    if suppressed.contains(&tid) {
        return Ok(None);
    }
    let mut turns_by_id =
        fetch_roost_turns_batch(roost, vec![tid.clone()], ReadMode::LocalOnly).await?;
    let Some(turn) = turns_by_id.remove(&tid) else {
        return Ok(None);
    };
    let mut collected = vec![turn];
    let projected = project_tail(&mut collected, &suppressed, encrypted);
    Ok(projected.into_iter().next().map(|item| item.entry))
}

/// Reads one bounded cold tail page (`reverse == true && boundary.is_none()`) from a
/// local Roost stream in its verified mode. Returns newest-to-oldest entries, `scanned` equal to
/// all raw header rows fetched across rounds, `continuation` as the oldest raw 32-hex
/// turn ID fetched, `partial: true`, and `revision` from `RoostQuery::Changes`.
pub(super) async fn cold_page(
    roost: &RoostHandle,
    reverse: bool,
    boundary: Option<&str>,
    limit: usize,
    encrypted: bool,
    local_owner_hex: Option<&str>,
) -> Result<NextRoostPage, RoostReadError> {
    if !reverse || boundary.is_some() {
        return Err(invalid_input("cold roost read supports the latest tail page only").into());
    }
    if limit == 0 || limit > SESSION_HISTORY_READ_MAX_PAGE {
        return Err(invalid_input("limit out of range").into());
    }

    let revision = read_roost_event_cursor(roost).await?;
    let batch_size = limit
        .saturating_mul(2)
        .clamp(COLD_HEADER_MIN_BATCH, COLD_HEADER_MAX_BATCH)
        .min(MAX_ROOST_RAW_BATCH);

    let mut cursor: Option<String> = None;
    let mut seen_turn_ids: HashSet<String> = HashSet::new();
    let mut collected_turns: Vec<RawRoostTurn> = Vec::new();
    let mut suppressed: HashSet<String> = HashSet::new();
    let mut scanned = 0usize;
    let mut continuation: Option<String> = None;
    let mut has_older_raw = false;
    let mut projected: Vec<ProjectedRoostEntry> = Vec::new();

    while scanned < COLD_MAX_SCANNED {
        let round_limit = batch_size.min(COLD_MAX_SCANNED - scanned);
        let headers_wire = match roost
            .read(
                RoostQuery::Headers {
                    before: cursor.clone(),
                    after: None,
                    limit: round_limit,
                },
                ReadMode::LocalOnly,
            )
            .await
        {
            Ok(val) => val,
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                return Err(RoostReadError::ReceiveHalted);
            }
            Err(err) => {
                let mapped = map_client_err(err);
                if mapped.kind == PortErrorKind::NotFound && scanned == 0 {
                    return Ok(NextRoostPage {
                        entries: Vec::new(),
                        scanned: 0,
                        more: false,
                        continuation: None,
                        partial: true,
                        revision,
                    });
                }
                return Err(RoostReadError::Port(mapped));
            }
        };

        let headers_json = json_from_wire_value(WireValue(headers_wire))?;
        let root = headers_json.get("data").unwrap_or(&headers_json);
        let (page_ids, page_owners, raw_has_more) =
            parse_headers_page(root, cursor.as_deref(), &mut seen_turn_ids, round_limit)?;
        if page_ids.is_empty() {
            has_older_raw = false;
            break;
        }

        scanned = scanned.saturating_add(page_ids.len());
        continuation = page_ids.last().cloned();
        has_older_raw = raw_has_more;

        let batch_suppressed =
            next_hidden_suppressed(roost, &page_ids, &page_owners, local_owner_hex).await?;
        let fetch_ids: Vec<String> = page_ids
            .iter()
            .filter(|tid| !batch_suppressed.contains(*tid))
            .cloned()
            .collect();
        suppressed.extend(batch_suppressed);

        if !fetch_ids.is_empty() {
            let mut turns_by_id =
                fetch_roost_turns_batch(roost, fetch_ids, ReadMode::LocalOnly).await?;
            for tid in &page_ids {
                if let Some(turn) = turns_by_id.remove(tid) {
                    collected_turns.push(turn);
                }
            }
        }

        projected = project_tail(&mut collected_turns, &suppressed, encrypted);
        if projected.len() >= limit || !raw_has_more || scanned >= COLD_MAX_SCANNED {
            break;
        }
        cursor = continuation.clone();
    }

    // Do not split a compact legacy record inside the storage adapter. The
    // service will apply the logical-row and byte limits with sibling cursors.
    let start = projected.len().saturating_sub(limit);
    let start = match (
        projected.get(start),
        start.checked_sub(1).and_then(|i| projected.get(i)),
    ) {
        (Some(first), Some(previous)) if first.primary_turn_id == previous.primary_turn_id => {
            start.saturating_sub(1)
        }
        _ => start,
    };
    let more = has_older_raw || start > 0;
    if start > 0 {
        continuation = projected
            .get(start)
            .map(|item| item.primary_turn_id.clone());
    }
    let entries: Vec<NextPrimary> = projected
        .into_iter()
        .skip(start)
        .rev()
        .map(|item| NextPrimary {
            key: item.primary_turn_id,
            entry: Some(item.entry),
        })
        .collect();

    Ok(NextRoostPage {
        entries,
        scanned,
        more,
        continuation,
        partial: true,
        revision,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tid(n: usize) -> String {
        format!("{n:032x}")
    }

    fn turn(id: &str, content: Value) -> RawRoostTurn {
        RawRoostTurn {
            turn_id: id.to_string(),
            owner_hex: "00".repeat(32),
            next_seq: 1,
            parents: Vec::new(),
            sealed: true,
            sealed_hash: Some("aa".repeat(32)),
            body_verified: true,
            hash_verified: true,
            content,
        }
    }

    fn envelope(biz: &str, segment: &str, content: Value) -> Value {
        json!({
            "lodyHistory": { "version": "1", "kind": "message", "businessId": biz, "segmentId": segment },
            "content": content,
        })
    }

    fn user_msg(biz: &str, text: &str) -> Value {
        json!({
            "id": biz, "role": "user", "timestamp": "2026-01-01T00:00:00Z",
            "items": [{ "type": "text", "text": text }],
        })
    }

    #[test]
    fn parse_headers_rejects_bad_cursor_and_duplicates() {
        let mut seen = HashSet::new();
        assert!(
            parse_headers_page(
                &json!({ "headers": [{ "header": { "turn_id": "bad" } }] }),
                None,
                &mut seen,
                32
            )
            .is_err()
        );
        let cur = tid(5);
        assert!(
            parse_headers_page(
                &json!({ "headers": [{ "header": { "turn_id": cur } }] }),
                Some(&cur),
                &mut seen,
                32
            )
            .is_err()
        );
        assert!(parse_headers_page(&json!({ "headers": [{ "header": { "turn_id": tid(6) } }, { "header": { "turn_id": tid(6) } }] }), None, &mut seen, 32).is_err());
        let mut seen_ok = HashSet::new();
        let (ids, _owners, has_more) = parse_headers_page(
            &json!({ "headers": [{ "header": { "turn_id": tid(7) } }] }),
            None,
            &mut seen_ok,
            1,
        )
        .expect("valid");
        assert_eq!(ids, vec![tid(7)]);
        assert!(has_more);
    }

    #[test]
    fn project_tail_reuses_state_supersession_suppression_and_legacy() {
        let owner = "00".repeat(32);
        let (t_asst, t_state, t_target, t_sup, t_supp, t_legacy) =
            (tid(1), tid(2), tid(3), tid(4), tid(5), tid(6));
        let mut raw = vec![
            turn(
                &t_legacy,
                json!({
                    "id": "leg-1", "lodyTurnId": "leg-1", "authorUserId": "user-1",
                    "userPrompt": "hi", "assistantBlocks": [{ "kind": "text", "text": "yo" }],
                    "outcome": "finished",
                }),
            ),
            turn(
                &t_supp,
                envelope("biz-supp", "primary", user_msg("biz-supp", "hidden")),
            ),
            RawRoostTurn {
                parents: vec![(t_target.clone(), "aa".repeat(32))],
                ..turn(
                    &t_sup,
                    json!({
                        "lodyHistory": { "version": "1", "kind": "supersession", "businessId": "sup-1", "segmentId": "supersession" },
                        "content": { "version": "1", "supersedes": [t_target] },
                    }),
                )
            },
            turn(
                &t_target,
                envelope("biz-old", "primary", user_msg("biz-old", "deleted")),
            ),
            turn(
                &t_state,
                envelope(
                    "biz-asst",
                    &format!("state:{t_asst}:{owner}:1"),
                    json!({
                        "format":"lody-message-state","version":1,"primaryTurnId":t_asst,
                        "patches":[{"kind":"spliceArray","path":[{"key":"items"}],"index":0,"delete":0,
                            "valuesJson":json!([{"type":"text","text":"patched"}]).to_string()}],
                    }),
                ),
            ),
            turn(
                &t_asst,
                envelope(
                    "biz-asst",
                    "primary",
                    json!({
                        "id": "biz-asst", "role": "assistant", "timestamp": "2026-01-01T00:00:00Z",
                        "items": [],
                    }),
                ),
            ),
        ];

        let suppressed = HashSet::from([t_supp]);
        let projected = project_tail(&mut raw, &suppressed, false);
        let ids: Vec<String> = projected
            .iter()
            .filter_map(|p| p.entry["id"].as_str().map(ToOwned::to_owned))
            .collect();
        assert_eq!(ids, vec!["biz-asst", "leg-1", "leg-1-assistant"]);
        assert_eq!(projected[0].entry["items"][0]["text"], json!("patched"));
        let protected = project_tail(&mut raw, &suppressed, true);
        assert_eq!(protected.len(), 1);
        assert_eq!(protected[0].entry["id"], "biz-asst");
    }
}
