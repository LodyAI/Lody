//! Roost-backed permission responses, proposal notice state patches, and pending input recovery.
//!
//! Keeps `turns.rs` and `session.rs` well below the `lody-arch-check` file-size ceiling while
//! enforcing Invariants 1, 2, 3, 6, and 7 across:
//! - `respondPermission`: deep backward lookup, `invalid_option` validation, single-batch atomic
//!   `CreateOnce` + `SealOnce`, replay conflict detection, and bounded upload confirmation.
//! - `inspectProposal` / `decideProposal`: deep backward notice lookup, `lody-message-state` v1
//!   `state:` patch synthesis validated against `is_valid_encrypted_proposal_outcome_update`,
//!   atomic write + seal, and bounded upload confirmation.
//! - `retryPendingInput`: `lookup_roost_user_turn` with bounded remote pull (never returning
//!   `NotSaved` on pull failure), backward scan up to `MAX_ROOST_RAW_PAGES`, pending-upload push
//!   recovery, `:meta` dispatch-pointer monotonicity guard, and `mq -> :sh:` promotion re-check.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, RoostTurnClassification,
    classify_raw_roost_turn_with_options, is_valid_encrypted_proposal_outcome_update,
    reconstruct_roost_entries_detailed_with_options, reconstruct_roost_entries_with_options,
};
use lody_mobile_projection::{
    RespondPermissionResultState, RetryPendingInputState, mq_item_matches_id,
};
use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    FlockScanQuery, RemoteHealthState, RepoError, RoomKey, RoomKind, RoostQuery, WireValue,
};
use loro_repo_client::{ClientError, Namespace, ReadMode};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use super::roost_write::{
    ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUploadOutcome, atomic_write_and_seal_roost_turn,
    build_lody_message_envelope, load_roost_writer_identity, roost_binding_key_b64,
    sync_roost_upload_bounded,
};
use super::turns::{publish_send_meta_cas, same_permission_outcome};
use super::{
    best_effort_feature_rpc, derive_owner_hex_from_seed, load_session_meta_fields_cas,
    now_epoch_ms, read_session_doc_root, trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::e2ee_runtime::SIGN_PERMISSION_RESPONSE;
use crate::error::{is_streams_http_403_client_err, map_client_err};
use crate::rooms::{
    DEFAULT_REMOTE_ID, json_from_wire_value, machine_flock_id, session_doc, session_doc_id,
    session_roost_id,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_recovery::find_workspace_remote_status;
use crate::session_sync_roost::{
    MAX_ROOST_RAW_PAGES, RoostBlockedSyncDecision, RoostReadError,
    classify_blocked_sync_decision_for_rooms, fetch_roost_turns_batch,
};

/// Bounded wait budget for remote Roost pull during `retryPendingInput` recovery.
pub(crate) const ROOST_RECOVERY_PULL_TIMEOUT_MS: u64 = 5_000;

const DEEP_SCAN_PAGE_LIMIT: usize = 128;

/// Matched permission request inside a reconstructed Roost assistant turn.
#[derive(Debug, Clone)]
pub(crate) struct FoundRoostPermission {
    pub assistant_id: String,
    pub item: Value,
    pub request: Value,
}

/// Matched proposal `system_notice` inside a Roost `primary` turn + its latest reconstructed view.
#[derive(Debug, Clone)]
pub(crate) struct FoundRoostNotice {
    pub primary_turn_id: String,
    pub latest_state_turn_id: Option<String>,
    pub business_id: String,
    pub primary_entry: Value,
    pub entry: Value,
    pub item_index: usize,
    pub name: String,
    pub meta: Value,
}

/// Result of inspecting a user turn across the session's Roost stream `{ws}:sh:{sid}`.
#[derive(Debug, Clone)]
pub(crate) enum RoostUserTurnLookup {
    /// Confirmed present in Roost and not stuck in local pending outbox.
    Confirmed {
        entry: Value,
        primary_turn_id: String,
        has_assistant_reply: bool,
        turns_oldest_first: Vec<RawRoostTurn>,
    },
    /// Sealed locally in Roost by this writer, but outbox upload has not yet been confirmed.
    PendingUpload {
        entry: Value,
        primary_turn_id: String,
        turns_oldest_first: Vec<RawRoostTurn>,
    },
    /// Primary Roost turn exists but was superseded by a sealed `supersession` turn.
    Superseded,
    /// Absent from the session's Roost stream within the bounded scan window.
    NotFound,
}

/// Returns `true` when `:meta` marks `input_id` as permanently retired for missing history.
pub(crate) fn meta_marks_missing_history(
    meta_fields: &BTreeMap<String, Value>,
    input_id: &str,
) -> bool {
    trimmed_str(meta_fields.get("lastMissingHistoryUserMsgId")).as_deref() == Some(input_id)
        || meta_fields
            .get("missingHistoryUserMsgIds")
            .and_then(|m| m.get(input_id))
            .and_then(Value::as_bool)
            == Some(true)
}

/// Builds the canonical `lodyHistory` v1 `permission_response` Roost envelope.
pub(crate) fn build_permission_response_envelope(
    request_id: &str,
    owner_hex: &str,
    assistant_id: &str,
    outcome: &Value,
) -> Value {
    let owner_lower = owner_hex.to_ascii_lowercase();
    json!({
        "lodyHistory": {
            "version": "1",
            "kind": "permission_response",
            "businessId": request_id,
            "segmentId": format!("response:{owner_lower}"),
        },
        "content": {
            "assistantBusinessId": assistant_id,
            "outcome": outcome,
        },
        "attachments": [],
    })
}

fn canonicalize_json(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(a, _)| *a);
            let mut out = Map::with_capacity(map.len());
            for (k, v) in entries {
                out.insert(k.clone(), canonicalize_json(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_json).collect()),
        other => other.clone(),
    }
}

/// Deterministically hashes `(base_state_turn_id, merged_patches)` into a 16-char lowercase hex
/// suffix for `state:<primaryHex>:<ownerHex>:notice-<hash16>`.
///
/// Identical retries against the same observed state reuse the exact same `CreateOnce` binding
/// key, while retries observing a newer peer sibling `state:` turn produce a fresh binding key
/// and append a merged `state:` turn instead of hitting a stale `CreateOnce` receipt.
pub(crate) fn deterministic_notice_state_suffix(
    base_state_turn_id: Option<&str>,
    patches: &[Value],
) -> String {
    let payload = json!({
        "baseStateTurnId": base_state_turn_id.map(str::to_ascii_lowercase),
        "patches": patches,
    });
    let digest = Sha256::digest(payload.to_string().as_bytes());
    format!("notice-{}", hex::encode(&digest[..8]))
}

/// Builds a canonical `lodyHistory` v1 `lody-message-state` `state:` patch envelope updating
/// proposal `items[idx].meta` fields relative to `primary_entry`.
///
/// Emits a `set` patch for every item whose `meta` differs from `primary_entry` (preserving
/// sibling proposal decisions on the same `system` turn because `apply_latest_valid_state`
/// applies the newest valid `state:` turn directly against `primary_entry`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_roost_notice_state_envelope(
    primary_turn_id: &str,
    latest_state_turn_id: Option<&str>,
    business_id: &str,
    owner_hex: &str,
    primary_entry: &Value,
    next_entry: &Value,
    target_item_index: usize,
) -> PortResult<(String, Value)> {
    let primary_lower = primary_turn_id.to_ascii_lowercase();
    let owner_lower = owner_hex.to_ascii_lowercase();

    let primary_items = primary_entry
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let next_items = next_entry
        .get("items")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut patches = Vec::new();
    for (idx, next_item) in next_items.iter().enumerate() {
        let primary_meta = primary_items.get(idx).and_then(|it| it.get("meta"));
        let next_meta = next_item.get("meta");
        if idx == target_item_index || primary_meta != next_meta {
            let meta_val = canonicalize_json(next_meta.unwrap_or(&json!({})));
            let content_json = serde_json::to_string(&meta_val).map_err(|err| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("encode notice state meta patch: {err}"),
                )
            })?;
            patches.push(json!({
                "kind": "set",
                "path": [
                    { "key": "items" },
                    { "index": idx },
                    { "key": "meta" },
                ],
                "contentJson": content_json,
            }));
        }
    }

    let suffix = deterministic_notice_state_suffix(latest_state_turn_id, &patches);
    let segment_id = format!("state:{primary_lower}:{owner_lower}:{suffix}");
    let content = json!({
        "format": "lody-message-state",
        "version": 1,
        "primaryTurnId": primary_lower,
        "patches": patches,
    });
    let envelope = build_lody_message_envelope(business_id, &segment_id, &content);
    Ok((segment_id, envelope))
}

/// Checks whether the workspace remote currently has pending/blocked outbox state affecting
/// this session's Roost stream room. Fails conservatively (`true`) on `remote_status` error
/// or any non-zero `pending_outbox` so callers never skip upload confirmation before publishing
/// `:meta` or reporting `Accepted`.
pub(crate) async fn roost_stream_has_pending_outbox_or_block(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> bool {
    let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await else {
        return true;
    };
    let Some(status) = statuses
        .iter()
        .find(|s| s.namespace == ws.0 && s.remote_id == DEFAULT_REMOTE_ID)
        .or_else(|| statuses.iter().find(|s| s.namespace == ws.0))
    else {
        return false;
    };
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
    let session_blocked = status.blocked_rooms.iter().any(|b| b.room == roost_room);
    session_blocked
        || status.pending_outbox > 0
        || status.paused
        || matches!(
            status.health,
            RemoteHealthState::Paused
                | RemoteHealthState::AuthRequired
                | RemoteHealthState::WriteDenied
                | RemoteHealthState::Retrying
        )
}

/// Matches a permission item against a projected or raw `itemId`, handling the exact
/// `toolCallId`/`itemId`/`id` keys as well as `session_items.rs`'s projected fallback
/// (`idx:{entryId}:{idx}`, `idx:{entryIdx}:{idx}`, `idx:{idx}`) and deduplicated
/// (`{base}#idx:{entryId}:{idx}`, `{base}#idx:{entryIdx}:{idx}`, `{base}#{idx}`) forms.
pub(super) fn permission_item_matches(
    entry_id: &str,
    entry_index: usize,
    item_index: usize,
    item: &Value,
    target_id: &str,
) -> bool {
    let matches_base = |candidate: &str| {
        ["toolCallId", "itemId", "id"]
            .iter()
            .any(|key| item.get(key).and_then(Value::as_str) == Some(candidate))
    };
    let matches_idx = |candidate: &str| {
        candidate == format!("idx:{entry_id}:{item_index}")
            || candidate == format!("idx:{entry_index}:{item_index}")
            || candidate == format!("idx:{item_index}")
    };
    if matches_base(target_id) || matches_idx(target_id) {
        return true;
    }
    if let Some((base_id, suffix)) = target_id.split_once('#')
        && (matches_base(base_id) || matches_idx(base_id))
    {
        return matches_idx(suffix)
            || suffix
                .strip_prefix("idx:")
                .and_then(|rest| rest.rsplit_once(':'))
                .is_some_and(|(mid, tail)| {
                    tail.parse::<usize>().ok() == Some(item_index)
                        && (mid == entry_id || mid.parse::<usize>().is_ok())
                })
            || suffix.parse::<usize>().ok() == Some(item_index);
    }
    false
}

fn derive_locations_from_diff_content(content: &Value) -> Option<Value> {
    let arr = content.as_array()?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for block in arr {
        if block.get("type").and_then(Value::as_str) != Some("diff") {
            continue;
        }
        if let Some(path) = block
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
            && seen.insert(path)
        {
            out.push(json!({ "path": path }));
        }
    }
    (!out.is_empty()).then_some(Value::Array(out))
}

/// Constructs the canonical merged prompt item (`mergeToolCallWithPermission` semantics) when
/// a standalone `type == "permission_request"` item shares `toolCallId` with a sibling
/// `tool_call` in the same assistant entry, ensuring `SIGN_PERMISSION_RESPONSE` signs the
/// identical prompt digest verified by TS/Rust daemons.
pub(super) fn merge_standalone_permission_prompt_item(
    items: &[Value],
    standalone: &Value,
) -> Value {
    let Some(tc_id) = standalone
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return standalone.clone();
    };
    let Some(sibling) = items.iter().rev().find(|it| {
        matches!(
            it.get("type").and_then(Value::as_str),
            None | Some("tool_call")
        ) && it.get("toolCallId").and_then(Value::as_str) == Some(tc_id)
    }) else {
        return standalone.clone();
    };
    let (Some(mut tc_obj), Some(st_obj)) = (sibling.as_object().cloned(), standalone.as_object())
    else {
        return standalone.clone();
    };

    tc_obj.insert("type".to_string(), json!("tool_call"));
    tc_obj.insert("toolCallId".to_string(), json!(tc_id));

    if tc_obj.get("title").is_none_or(Value::is_null)
        && let Some(t) = st_obj.get("title").filter(|v| !v.is_null())
    {
        tc_obj.insert("title".to_string(), t.clone());
    }
    let is_usable_kind = |v: &&Value| !v.is_null() && v.as_str() != Some("permission_request");
    if tc_obj.get("kind").is_none_or(Value::is_null)
        && let Some(k) = st_obj
            .get("toolKind")
            .filter(is_usable_kind)
            .or_else(|| st_obj.get("tool_kind").filter(is_usable_kind))
            .or_else(|| st_obj.get("kind").filter(is_usable_kind))
    {
        tc_obj.insert("kind".to_string(), k.clone());
    }

    let existing_outcome = tc_obj
        .get("permissionRequest")
        .and_then(|pr| pr.get("outcome"))
        .filter(|v| !v.is_null())
        .cloned();
    let mut pr = Map::new();
    if let Some(req_id) = st_obj.get("requestId") {
        pr.insert("requestId".to_string(), req_id.clone());
    }
    if let Some(opts) = st_obj.get("options") {
        pr.insert("options".to_string(), opts.clone());
    }
    if let Some(meta) = st_obj.get("_meta") {
        pr.insert("_meta".to_string(), meta.clone());
    }
    if let Some(outcome) = st_obj
        .get("outcome")
        .filter(|v| !v.is_null())
        .cloned()
        .or(existing_outcome)
    {
        pr.insert("outcome".to_string(), outcome);
    }

    let effective_kind = tc_obj.get("kind").and_then(Value::as_str);
    let is_pending_switch_mode =
        effective_kind == Some("switch_mode") && pr.get("outcome").is_none_or(Value::is_null);
    let st_content = st_obj
        .get("content")
        .filter(|v| !v.is_null() && v.as_array().is_none_or(|a| !a.is_empty()));
    if (is_pending_switch_mode || tc_obj.get("content").is_none_or(Value::is_null))
        && let Some(ct) = st_content
    {
        tc_obj.insert("content".to_string(), ct.clone());
    }
    let st_locations = st_obj
        .get("locations")
        .filter(|v| !v.is_null() && v.as_array().is_none_or(|a| !a.is_empty()))
        .cloned()
        .or_else(|| st_content.and_then(derive_locations_from_diff_content));
    if tc_obj.get("locations").is_none_or(Value::is_null)
        && let Some(locs) = st_locations
    {
        tc_obj.insert("locations".to_string(), locs);
    }
    if tc_obj.get("rawInput").is_none_or(Value::is_null)
        && let Some(ri) = st_obj
            .get("rawInput")
            .or_else(|| st_obj.get("raw_input"))
            .filter(|v| !v.is_null())
    {
        tc_obj.insert("rawInput".to_string(), ri.clone());
    }
    tc_obj.insert("permissionRequest".to_string(), Value::Object(pr));
    Value::Object(tc_obj)
}

/// Locates a matching permission request in Loro `history` (supporting both
/// `tool_call.permissionRequest` and standalone `type == "permission_request"` items,
/// with projected `idx:` / `#idx:` itemId matching).
/// Returns `(history_index, item_index, is_standalone, request_object)`.
pub(super) fn find_loro_permission_item<'a>(
    history: &'a [Value],
    target_entry_id: Option<&str>,
    target_item_id: Option<&str>,
    request_id: &str,
) -> Option<(usize, usize, bool, &'a Value)> {
    for (h_idx, entry) in history.iter().enumerate() {
        let entry_id = entry.get("id").and_then(Value::as_str).unwrap_or("");
        if let Some(eid) = target_entry_id
            && entry_id != eid
            && format!("idx:{h_idx}") != eid
        {
            continue;
        }
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        for (i_idx, item) in items.iter().enumerate() {
            if let Some(iid) = target_item_id
                && !permission_item_matches(entry_id, h_idx, i_idx, item, iid)
            {
                continue;
            }
            if let Some(perm) = item.get("permissionRequest")
                && perm.get("requestId").and_then(Value::as_str) == Some(request_id)
            {
                return Some((h_idx, i_idx, false, perm));
            }
            if item.get("type").and_then(Value::as_str) == Some("permission_request")
                && item.get("requestId").and_then(Value::as_str) == Some(request_id)
            {
                return Some((h_idx, i_idx, true, item));
            }
        }
    }
    None
}

/// Searches reconstructed Roost turns for a matching permission request (supporting both
/// `tool_call.permissionRequest` and standalone `type == "permission_request"` items,
/// with projected `idx:` / `#idx:` itemId matching and sibling `tool_call` prompt merging).
pub(crate) fn find_roost_permission_turn(
    roost_turns: &[RawRoostTurn],
    target_entry_id: Option<&str>,
    target_item_id: Option<&str>,
    request_id: &str,
    roost_opts: &RoostProjectionOptions,
) -> Option<FoundRoostPermission> {
    let entries = reconstruct_roost_entries_with_options(roost_turns, roost_opts);
    for (entry_idx, entry) in entries.iter().enumerate() {
        let Some(entry_id) = entry.get("id").and_then(Value::as_str) else {
            continue;
        };
        if let Some(expected_eid) = target_entry_id
            && entry_id != expected_eid
        {
            continue;
        }
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        for (item_idx, item) in items.iter().enumerate() {
            if let Some(expected_iid) = target_item_id
                && !permission_item_matches(entry_id, entry_idx, item_idx, item, expected_iid)
            {
                continue;
            }
            if let Some(perm) = item.get("permissionRequest")
                && perm.get("requestId").and_then(Value::as_str) == Some(request_id)
            {
                return Some(FoundRoostPermission {
                    assistant_id: entry_id.to_string(),
                    item: item.clone(),
                    request: perm.clone(),
                });
            }
            if item.get("type").and_then(Value::as_str) == Some("permission_request")
                && item.get("requestId").and_then(Value::as_str) == Some(request_id)
            {
                return Some(FoundRoostPermission {
                    assistant_id: entry_id.to_string(),
                    item: merge_standalone_permission_prompt_item(items, item),
                    request: item.clone(),
                });
            }
        }
    }
    None
}

pub(crate) async fn map_roost_read_error(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    err: RoostReadError,
) -> PortError {
    match err {
        RoostReadError::ReceiveHalted => {
            let reason = match super::roost_access::resolve_e2ee_custody_state(
                runtime.e2ee_engine().as_ref(),
                ws,
            )
            .await
            {
                super::roost_access::CustodyVerdict::Terminal { reason, .. } => reason,
                _ => "e2ee_upgrade_required".to_string(),
            };
            PortError::new(PortErrorKind::Forbidden, reason)
        }
        RoostReadError::Port(port) => port,
    }
}

/// Outcome of a bounded backward scan across `{ws}:sh:{sid}` distinguishing exhaustive
/// stream-start completion from budget truncation (`MAX_ROOST_RAW_PAGES` hit with `has_more`).
#[derive(Debug)]
enum BackwardScanOutcome<T> {
    Found(T, Vec<RawRoostTurn>),
    ReachedStart(Vec<RawRoostTurn>),
    Truncated(Vec<RawRoostTurn>),
}

/// Scans `{ws}:sh:{sid}` backward up to `MAX_ROOST_RAW_PAGES` pages until `predicate` matches
/// on the accumulated turns (oldest-first), or the stream is exhausted / truncated.
async fn scan_roost_stream_backward<T, F>(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    read_mode: ReadMode,
    predicate: F,
) -> Result<BackwardScanOutcome<T>, RoostReadError>
where
    F: FnMut(&[RawRoostTurn]) -> Option<T>,
{
    scan_roost_stream_backward_with_budget(
        ns,
        ws,
        sid,
        read_mode,
        MAX_ROOST_RAW_PAGES,
        DEEP_SCAN_PAGE_LIMIT,
        predicate,
    )
    .await
}

async fn scan_roost_stream_backward_with_budget<T, F>(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    read_mode: ReadMode,
    max_pages: usize,
    page_limit: usize,
    mut predicate: F,
) -> Result<BackwardScanOutcome<T>, RoostReadError>
where
    F: FnMut(&[RawRoostTurn]) -> Option<T>,
{
    let roost = ns.roost(session_roost_id(ws, sid));
    let mut cursor: Option<String> = None;
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut collected_newest_first: Vec<RawRoostTurn> = Vec::new();
    let mut truncated = false;
    let max_pages = max_pages.max(1);
    let page_limit = page_limit.max(1);

    for page_idx in 0..max_pages {
        let headers_wire = match roost
            .read(
                RoostQuery::Headers {
                    before: cursor.clone(),
                    after: None,
                    limit: page_limit,
                },
                read_mode,
            )
            .await
        {
            Ok(val) => val,
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                return Err(RoostReadError::ReceiveHalted);
            }
            Err(err) => {
                let mapped = map_client_err(err);
                if mapped.kind == PortErrorKind::NotFound {
                    if page_idx == 0 {
                        return Ok(BackwardScanOutcome::ReachedStart(Vec::new()));
                    }
                    break;
                }
                return Err(RoostReadError::Port(mapped));
            }
        };

        let headers_json = json_from_wire_value(WireValue(headers_wire))?;
        let root = headers_json.get("data").unwrap_or(&headers_json);
        let headers = root
            .get("headers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if headers.is_empty() {
            break;
        }

        let mut header_turn_ids: Vec<String> = Vec::with_capacity(headers.len());
        for h in &headers {
            if let Some(tid) = h
                .pointer("/header/turn_id")
                .or_else(|| h.get("turn_id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                header_turn_ids.push(tid.to_ascii_lowercase());
            }
        }
        let raw_has_more = root
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(headers.len() >= page_limit);
        let page_oldest_id = header_turn_ids.last().cloned();
        if header_turn_ids.is_empty() {
            break;
        }

        let fetch_ids: Vec<String> = header_turn_ids
            .iter()
            .filter(|tid| !seen_ids.contains(*tid))
            .cloned()
            .collect();
        let mut decoded = if fetch_ids.is_empty() {
            std::collections::HashMap::new()
        } else {
            fetch_roost_turns_batch(&roost, fetch_ids, read_mode).await?
        };
        for tid in &header_turn_ids {
            if seen_ids.insert(tid.clone())
                && let Some(turn) = decoded.remove(tid)
            {
                collected_newest_first.push(turn);
            }
        }

        let mut oldest_first = collected_newest_first.clone();
        oldest_first.reverse();
        if let Some(found) = predicate(&oldest_first) {
            return Ok(BackwardScanOutcome::Found(found, oldest_first));
        }

        if !raw_has_more || page_oldest_id.is_none() || page_oldest_id == cursor {
            break;
        }
        if page_idx + 1 == max_pages {
            truncated = true;
            break;
        }
        cursor = page_oldest_id;
    }

    collected_newest_first.reverse();
    if truncated {
        Ok(BackwardScanOutcome::Truncated(collected_newest_first))
    } else {
        Ok(BackwardScanOutcome::ReachedStart(collected_newest_first))
    }
}

/// Ensures `room` exists in local `RepoEngine` storage prior to `Namespace::sync_rooms`.
///
/// `sync_rooms(..., pull_only: true)` skips rooms absent from local `storage.room_meta`, so
/// calling `read(..., ReadMode::LocalOnly)` on the typed handle creates the local room entry
/// (with schema for `:s:<sid>`) before any remote pull runs.
async fn ensure_room_for_strict_pull_raw(
    ns: &Namespace,
    sid: &SessionId,
    room: &RoomKey,
) -> Result<(), RoostReadError> {
    match room.kind {
        RoomKind::RoostStream => {
            let roost = ns.roost(room.id.clone());
            match roost
                .read(
                    RoostQuery::Headers {
                        before: None,
                        after: None,
                        limit: 1,
                    },
                    ReadMode::LocalOnly,
                )
                .await
            {
                Ok(_) => Ok(()),
                Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                    Err(RoostReadError::ReceiveHalted)
                }
                Err(err) => {
                    let mapped = map_client_err(err);
                    if mapped.kind == PortErrorKind::NotFound {
                        Ok(())
                    } else {
                        Err(RoostReadError::Port(mapped))
                    }
                }
            }
        }
        RoomKind::LoroDoc => {
            let doc = session_doc(ns, sid);
            match doc.read(Vec::new(), ReadMode::LocalOnly).await {
                Ok(_) => Ok(()),
                Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                    Err(RoostReadError::ReceiveHalted)
                }
                Err(err) => {
                    let mapped = map_client_err(err);
                    if mapped.kind == PortErrorKind::NotFound {
                        Ok(())
                    } else {
                        Err(RoostReadError::Port(mapped))
                    }
                }
            }
        }
        RoomKind::Flock => {
            let res = if *room == RoomKey::meta() {
                ns.meta().read(ReadMode::LocalOnly).await.map(|_| ())
            } else {
                ns.flock(room.id.clone())
                    .scan(
                        FlockScanQuery {
                            limit: Some(1),
                            ..FlockScanQuery::default()
                        },
                        ReadMode::LocalOnly,
                    )
                    .await
                    .map(|_| ())
            };
            match res {
                Ok(()) => Ok(()),
                Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                    Err(RoostReadError::ReceiveHalted)
                }
                Err(err) => {
                    let mapped = map_client_err(err);
                    if mapped.kind == PortErrorKind::NotFound {
                        Ok(())
                    } else {
                        Err(RoostReadError::Port(mapped))
                    }
                }
            }
        }
        _ => Ok(()),
    }
}

/// Performs an explicit bounded remote pull of `room` (`pull_only: true`) and fails closed
/// on timeout, transport error, paused/auth-required/retrying remote, `ReceiveHalted`, or
/// `blocked_rooms > 0` affecting this session, while allowing Guests (`ReadAllowedWriteBlocked`).
///
/// Ensures cold rooms exist locally before calling `ns.sync_rooms` so cold sessions (never opened
/// locally yet) never silently skip remote pulls, and allows at most one immediate idempotent
/// retry within the same `timeout_ms` deadline so stale HTTP/1.1 keep-alive connections recover
/// cleanly while real 5xx/offline/paused/blocked remotes still fail closed.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn pull_room_strict_bounded_raw(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    room: RoomKey,
    timeout_ms: u64,
    timeout_reason: &'static str,
) -> Result<(), RoostReadError> {
    let run = async {
        ensure_room_for_strict_pull_raw(ns, sid, &room).await?;
        let mut attempt = 0u8;
        loop {
            attempt += 1;
            match ns
                .sync_rooms(vec![room.clone()], Some(DEFAULT_REMOTE_ID), true)
                .await
            {
                Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                    return Err(RoostReadError::ReceiveHalted);
                }
                Err(raw) => {
                    let is_http_403 = is_streams_http_403_client_err(&raw);
                    let mapped = map_client_err(raw);
                    if is_http_403 || mapped.kind == PortErrorKind::Forbidden {
                        return Err(RoostReadError::Port(PortError::new(
                            PortErrorKind::Forbidden,
                            mapped.message,
                        )));
                    }
                    if attempt < 2 {
                        continue;
                    }
                    return Err(RoostReadError::Port(PortError::new(
                        PortErrorKind::Unavailable,
                        mapped.message,
                    )));
                }
                Ok(report) if report.blocked_rooms > 0 => {
                    let statuses = ns
                        .remote_status(Some(DEFAULT_REMOTE_ID))
                        .await
                        .unwrap_or_default();
                    let e2ee_state = match super::roost_access::resolve_e2ee_custody_state(
                        runtime.e2ee_engine().as_ref(),
                        ws,
                    )
                    .await
                    {
                        super::roost_access::CustodyVerdict::Plaintext => None,
                        super::roost_access::CustodyVerdict::Active(state) => Some(state),
                        super::roost_access::CustodyVerdict::Terminal { reason, .. } => {
                            return Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Forbidden,
                                reason,
                            )));
                        }
                    };
                    let read_only_role = runtime.role_policy_for(ws)
                        == crate::port::WorkspaceRolePolicy::ReadOnlyRole;
                    let target_rooms = [room.clone()];
                    return match classify_blocked_sync_decision_for_rooms(
                        ws,
                        &target_rooms,
                        &statuses,
                        e2ee_state.as_ref(),
                        read_only_role,
                        report.blocked_rooms,
                        false,
                    ) {
                        RoostBlockedSyncDecision::Terminal { reason, .. } => Err(
                            RoostReadError::Port(PortError::new(PortErrorKind::Forbidden, reason)),
                        ),
                        RoostBlockedSyncDecision::TransientRetrying { reason, .. } => {
                            Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Unavailable,
                                reason,
                            )))
                        }
                        RoostBlockedSyncDecision::ReadAllowedWriteBlocked { .. }
                        | RoostBlockedSyncDecision::UnrelatedRoomsOnly => Ok(()),
                    };
                }
                Ok(_) => {
                    // `sync_rooms(..., pull_only: true)` skips pulling and still returns
                    // `Ok(blocked_rooms: 0)` when the remote is `Paused`, and workspace-wide
                    // `AuthRequired` or empty-list `ProtectionBlocked` also prevents trusting
                    // local state. By contrast, `RemoteHealthState::Retrying` from an unrelated
                    // room's outbox push (e.g. write-only 503 while GET pull succeeded) does NOT
                    // invalidate a successful `pull_listed_rooms` for `room`.
                    let statuses =
                        ns.remote_status(Some(DEFAULT_REMOTE_ID))
                            .await
                            .map_err(|err| {
                                RoostReadError::Port(PortError::new(
                                    PortErrorKind::Unavailable,
                                    map_client_err(err).message,
                                ))
                            })?;
                    if let Some(status) = find_workspace_remote_status(ws, &statuses) {
                        if status.paused || status.health == RemoteHealthState::Paused {
                            return Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Unavailable,
                                status
                                    .last_error
                                    .clone()
                                    .unwrap_or_else(|| "sync_paused".to_string()),
                            )));
                        }
                        if status.health == RemoteHealthState::AuthRequired {
                            return Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Unavailable,
                                status
                                    .last_error
                                    .clone()
                                    .unwrap_or_else(|| "sync_auth_required".to_string()),
                            )));
                        }
                        if status.health == RemoteHealthState::ProtectionBlocked
                            && status.blocked_rooms.is_empty()
                        {
                            return Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Unavailable,
                                status
                                    .last_error
                                    .clone()
                                    .unwrap_or_else(|| "e2ee_key_pending".to_string()),
                            )));
                        }
                    }
                    return Ok(());
                }
            }
        }
    };
    tokio::time::timeout(Duration::from_millis(timeout_ms.max(1)), run)
        .await
        .unwrap_or_else(|_| {
            Err(RoostReadError::Port(PortError::new(
                PortErrorKind::Unavailable,
                timeout_reason,
            )))
        })
}

/// Performs an explicit bounded remote pull of `room` (`pull_only: true`) and maps any
/// `RoostReadError` (including `ReceiveHalted`) via [`map_roost_read_error`].
#[allow(clippy::too_many_arguments)]
pub(crate) async fn pull_room_strict_bounded(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    room: RoomKey,
    _encrypted: bool,
    timeout_ms: u64,
    timeout_reason: &'static str,
) -> PortResult<()> {
    match pull_room_strict_bounded_raw(runtime, ns, ws, sid, room, timeout_ms, timeout_reason).await
    {
        Ok(()) => Ok(()),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Ensures `:meta` and `{ws}:wf` exist in local `RepoEngine` storage BEFORE calling
/// `ns.sync_rooms([:meta, {ws}:wf], Some("default"), true)` (`INV-2`), failing closed on
/// HTTP 403 / 503 / `ReceiveHalted` / `Paused` / `AuthRequired` / blocked catalog rooms while
/// preserving Guest `ReadAllowedWriteBlocked`.
pub(crate) async fn pull_catalog_rooms_strict(
    ns: &Namespace,
    ws: &WorkspaceId,
    ws_flock_id: &str,
    read_only_role: bool,
) -> PortResult<()> {
    let wf_room = RoomKey::flock(ws_flock_id.to_string());
    let rooms = vec![RoomKey::meta(), wf_room];
    let dummy_sid = SessionId("catalog-meta".to_string());
    for room in &rooms {
        match ensure_room_for_strict_pull_raw(ns, &dummy_sid, room).await {
            Ok(()) => {}
            Err(RoostReadError::ReceiveHalted) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_upgrade_required",
                ));
            }
            Err(RoostReadError::Port(err)) => return Err(err),
        }
    }

    let mut attempt = 0u8;
    loop {
        attempt += 1;
        match ns
            .sync_rooms(rooms.clone(), Some(DEFAULT_REMOTE_ID), true)
            .await
        {
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_upgrade_required",
                ));
            }
            Err(raw) => {
                let is_http_403 = is_streams_http_403_client_err(&raw);
                let mapped = map_client_err(raw);
                if is_http_403 || mapped.kind == PortErrorKind::Forbidden {
                    return Err(PortError::new(PortErrorKind::Forbidden, mapped.message));
                }
                if attempt < 2 {
                    continue;
                }
                return Err(PortError::new(PortErrorKind::Unavailable, mapped.message));
            }
            Ok(report) if report.blocked_rooms > 0 => {
                let statuses = ns
                    .remote_status(Some(DEFAULT_REMOTE_ID))
                    .await
                    .unwrap_or_default();
                return match classify_blocked_sync_decision_for_rooms(
                    ws,
                    &rooms,
                    &statuses,
                    None,
                    read_only_role,
                    report.blocked_rooms,
                    false,
                ) {
                    RoostBlockedSyncDecision::Terminal { reason, .. } => {
                        Err(PortError::new(PortErrorKind::Forbidden, reason))
                    }
                    RoostBlockedSyncDecision::TransientRetrying { reason, .. } => {
                        Err(PortError::new(PortErrorKind::Unavailable, reason))
                    }
                    RoostBlockedSyncDecision::ReadAllowedWriteBlocked { .. }
                    | RoostBlockedSyncDecision::UnrelatedRoomsOnly => Ok(()),
                };
            }
            Ok(_) => {
                let statuses = ns
                    .remote_status(Some(DEFAULT_REMOTE_ID))
                    .await
                    .map_err(|err| {
                        PortError::new(PortErrorKind::Unavailable, map_client_err(err).message)
                    })?;
                if let Some(status) = find_workspace_remote_status(ws, &statuses) {
                    if status.paused || status.health == RemoteHealthState::Paused {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            status
                                .last_error
                                .clone()
                                .unwrap_or_else(|| "sync_paused".to_string()),
                        ));
                    }
                    if status.health == RemoteHealthState::AuthRequired {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            status
                                .last_error
                                .clone()
                                .unwrap_or_else(|| "sync_auth_required".to_string()),
                        ));
                    }
                    if status.health == RemoteHealthState::ProtectionBlocked
                        && status.blocked_rooms.is_empty()
                    {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            status
                                .last_error
                                .clone()
                                .unwrap_or_else(|| "e2ee_key_pending".to_string()),
                        ));
                    }
                }
                return Ok(());
            }
        }
    }
}

/// Ensures discovered `{ws}:mf:{mid}` machine flocks exist locally and performs a best-effort
/// pull-only sync so machine capability/config rows are hydrated without `ReadMode::PullOnce`.
pub(crate) async fn pull_machine_flocks_best_effort(
    ns: &Namespace,
    ws: &WorkspaceId,
    machine_ids: &[String],
) {
    if machine_ids.is_empty() {
        return;
    }
    let mut rooms = Vec::with_capacity(machine_ids.len());
    for mid in machine_ids {
        let flock_id = machine_flock_id(ws, &MachineId(mid.clone()));
        if ns
            .flock(flock_id.clone())
            .scan(
                FlockScanQuery {
                    limit: Some(1),
                    ..FlockScanQuery::default()
                },
                ReadMode::LocalOnly,
            )
            .await
            .is_ok()
        {
            rooms.push(RoomKey::flock(flock_id));
        }
    }
    if !rooms.is_empty() {
        drop(ns.sync_rooms(rooms, Some(DEFAULT_REMOTE_ID), true).await);
    }
}

#[allow(clippy::too_many_arguments)]
async fn find_roost_permission_in_stream(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    remote_configured: bool,
    encrypted: bool,
    target_entry_id: Option<&str>,
    target_item_id: Option<&str>,
    request_id: &str,
    roost_opts: &RoostProjectionOptions,
) -> PortResult<Option<FoundRoostPermission>> {
    if remote_configured {
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
        pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            sid,
            roost_room,
            encrypted,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "upload_failed",
        )
        .await?;
    }
    match scan_roost_stream_backward(ns, ws, sid, ReadMode::LocalOnly, |turns| {
        find_roost_permission_turn(
            turns,
            target_entry_id,
            target_item_id,
            request_id,
            roost_opts,
        )
    })
    .await
    {
        Ok(BackwardScanOutcome::Found(hit, _)) => Ok(Some(hit)),
        Ok(BackwardScanOutcome::ReachedStart(_) | BackwardScanOutcome::Truncated(_)) => Ok(None),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

async fn read_recorded_permission_outcome(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    turn_id_hex: &str,
) -> Option<Value> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let wire = roost
        .read(
            RoostQuery::Turns {
                turn_ids: vec![turn_id_hex.to_string()],
            },
            ReadMode::LocalOnly,
        )
        .await
        .ok()?;
    let json_val = json_from_wire_value(WireValue(wire)).ok()?;
    let root = json_val.get("data").unwrap_or(&json_val);
    let first = root.get("turns").and_then(Value::as_array)?.first()?;
    let turn = RawRoostTurn::from_roost_turns_item(first)?;
    turn.content
        .get("content")
        .and_then(|c| c.get("outcome"))
        .cloned()
}

/// Parameters for executing a Roost `respondPermission` write.
pub(crate) struct RoostRespondPermissionArgs<'a> {
    pub runtime: &'a LodyClientRuntime,
    pub ws: &'a WorkspaceId,
    pub ns: &'a Namespace,
    pub sid: &'a SessionId,
    pub catalog_coord: &'a Arc<WorkspaceCatalogCoordinator>,
    pub session_coord: &'a Arc<WorkspaceSessionCoordinator>,
    pub encrypted: bool,
    pub target_machine_id: &'a str,
    pub target_entry_id: Option<&'a str>,
    pub target_item_id: Option<&'a str>,
    pub request_id: &'a str,
    pub option_id: &'a str,
    pub cancelled: bool,
    pub has_explicit_outcome: bool,
    pub explicit_outcome: Option<&'a Value>,
    pub answers_val: Option<&'a Value>,
    pub writer_seed_b64: Option<&'a str>,
    pub owner_hex: Option<&'a str>,
}

/// Handles `respondPermission` for a Roost-backed session:
/// - Fast-path lookup in tracked turns + bounded backward stream scan (`MAX_ROOST_RAW_PAGES`)
/// - `invalid_option` validation matching Loro
/// - Idempotency / conflict detection (including replayed local `CreateOnce` writes)
/// - Single-batch atomic `CreateOnce` + `SealOnce` with deterministic `key_b64`
/// - Bounded remote upload ACK (failing on `Terminal`/`WriteBlocked`/`OfflineOrTimeout`).
pub(crate) async fn respond_roost_permission(
    args: RoostRespondPermissionArgs<'_>,
) -> PortResult<RespondPermissionResultState> {
    let (seed_b64, derived_owner_hex) = match args
        .writer_seed_b64
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(seed) => (seed.to_string(), derive_owner_hex_from_seed(seed)?),
        None => load_roost_writer_identity(args.runtime).await?,
    };
    let owner_hex = args
        .owner_hex
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(|| derived_owner_hex.to_ascii_lowercase());

    let mut roost_opts = args.session_coord.roost_projection_options();
    roost_opts.encrypted = args.encrypted;
    roost_opts.local_owner_hex = Some(owner_hex.clone());

    let remote_configured = args.session_coord.is_remote_configured();
    // Always pull fresh stream state strictly before mutating so peer responses or daemon
    // `state:` patches resolving `request_id` are observed accurately (`Conflict` vs `Accepted`)
    // and remote pull errors fail closed instead of sealing a conflicting outbox turn.
    let found = find_roost_permission_in_stream(
        args.runtime,
        args.ns,
        args.ws,
        args.sid,
        remote_configured,
        args.encrypted,
        args.target_entry_id,
        args.target_item_id,
        args.request_id,
        &roost_opts,
    )
    .await?;

    let Some(found) = found else {
        return Ok(RespondPermissionResultState::Stale);
    };

    let outcome_val = if let Some(explicit) = args.explicit_outcome {
        explicit.clone()
    } else if args.cancelled {
        json!({ "outcome": "cancelled" })
    } else {
        super::turns::build_permission_outcome(
            args.option_id,
            args.answers_val,
            found.request.get("_meta"),
        )
    };

    if let Some(existing) = found.request.get("outcome").filter(|v| !v.is_null()) {
        if !same_permission_outcome(existing, &outcome_val) {
            return Ok(RespondPermissionResultState::Conflict);
        }
        if remote_configured
            && roost_stream_has_pending_outbox_or_block(args.ns, args.ws, args.sid).await
        {
            return finish_roost_permission_upload(
                args.runtime,
                args.ns,
                args.ws,
                args.sid,
                args.catalog_coord,
                args.session_coord,
                remote_configured,
            )
            .await;
        }
        return Ok(RespondPermissionResultState::Accepted);
    }

    if !args.cancelled
        && !args.has_explicit_outcome
        && let Some(options) = found.request.get("options").and_then(Value::as_array)
        && !options.is_empty()
        && !options
            .iter()
            .any(|o| o.get("optionId").and_then(Value::as_str) == Some(args.option_id))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_option",
        ));
    }

    let mut signed_outcome = outcome_val.clone();
    if args.encrypted {
        let reply = args
            .runtime
            .e2ee_engine()
            .execute_s5_rpc(
                SIGN_PERMISSION_RESPONSE,
                json!({
                    "workspaceId": args.ws.0,
                    "targetMachineId": args.target_machine_id,
                    "sessionId": args.sid.0,
                    "requestId": args.request_id,
                    "item": found.item,
                    "outcome": signed_outcome,
                }),
            )
            .await?;
        if let Some(intent) = trimmed_str(reply.get("e2eeIntent")) {
            signed_outcome["e2eeIntent"] = json!(intent);
        }
    }

    let segment_id = format!("response:{owner_hex}");
    let envelope = build_permission_response_envelope(
        args.request_id,
        &owner_hex,
        &found.assistant_id,
        &signed_outcome,
    );
    let key_b64 = roost_binding_key_b64("permission_response", args.request_id, &segment_id);

    let write_res = atomic_write_and_seal_roost_turn(
        args.ns, args.ws, args.sid, &seed_b64, &key_b64, &envelope,
    )
    .await?;

    if write_res.replayed
        && let Some(existing_tid) = write_res.turn_id_hex.as_deref()
        && let Some(recorded_outcome) =
            read_recorded_permission_outcome(args.ns, args.ws, args.sid, existing_tid).await
        && !same_permission_outcome(&recorded_outcome, &outcome_val)
    {
        return Ok(RespondPermissionResultState::Conflict);
    }

    finish_roost_permission_upload(
        args.runtime,
        args.ns,
        args.ws,
        args.sid,
        args.catalog_coord,
        args.session_coord,
        remote_configured,
    )
    .await
}

async fn finish_roost_permission_upload(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    remote_configured: bool,
) -> PortResult<RespondPermissionResultState> {
    let upload = sync_roost_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
        false,
    )
    .await;
    match upload {
        RoostUploadOutcome::Confirmed => {
            drop(catalog_coord.flush_after_mutation().await);
            drop(session_coord.refresh_session(sid, false, true).await);
            Ok(RespondPermissionResultState::Accepted)
        }
        RoostUploadOutcome::Terminal { reason } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Err(PortError::new(PortErrorKind::Forbidden, reason))
        }
        RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            let mapped_reason = if matches!(
                reason.as_str(),
                "workspace_read_only"
                    | "e2ee_upgrade_required"
                    | "e2ee_device_revoked"
                    | "e2ee_workspace_locked"
                    | "e2ee_sealing_held"
                    | "roost_input_unsupported"
            ) {
                reason
            } else {
                // Map server-side HTTP 403 / WriteDenied (e.g. role demoted remotely) to
                // `workspace_read_only` (in `PROPOSAL_KNOWN_CODES`) so `proposal_write_error`
                // never degrades a permanent 403 into `proposal_write_unknown`.
                "workspace_read_only".to_string()
            };
            Err(PortError::new(PortErrorKind::Forbidden, mapped_reason))
        }
        RoostUploadOutcome::OfflineOrTimeout { .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Err(PortError::new(PortErrorKind::Unavailable, "upload_failed"))
        }
    }
}

/// Locates a proposal `system_notice` inside raw Roost turns using projection's authoritative
/// primary selection (`reconstruct_roost_entries_detailed_with_options`), guaranteeing that
/// `primary_turn_id` and `primary_entry` always match what `reconstruct_roost_entries_with_options`
/// renders (even when duplicate primaries with the same `businessId` exist in the stream).
pub(crate) fn find_roost_notice_in_turns(
    roost_turns: &[RawRoostTurn],
    entry_id: &str,
    item_id: &str,
    roost_opts: &RoostProjectionOptions,
) -> Option<FoundRoostNotice> {
    let (reconstructed, _) =
        reconstruct_roost_entries_detailed_with_options(roost_turns, roost_opts);
    for (i, projected) in reconstructed.iter().enumerate() {
        let entry = &projected.entry;
        if entry["id"] != entry_id && format!("idx:{i}") != entry_id {
            continue;
        }
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        if let Some((j, item)) = items.iter().enumerate().find(|(j, item)| {
            let matches = item["itemId"] == item_id
                || item["id"] == item_id
                || [
                    format!("idx:{entry_id}:{j}"),
                    format!("idx:{i}:{j}"),
                    format!("idx:{j}"),
                ]
                .iter()
                .any(|candidate| candidate == item_id);
            matches && item.get("type").and_then(Value::as_str) == Some("system_notice")
        }) {
            let business_id = projected
                .business_id
                .clone()
                .or_else(|| {
                    entry
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                })
                .unwrap_or_else(|| entry_id.to_string());
            return Some(FoundRoostNotice {
                primary_turn_id: projected.primary_turn_id.clone(),
                latest_state_turn_id: projected.latest_state_turn_id.clone(),
                business_id,
                primary_entry: projected.primary_entry.clone(),
                entry: entry.clone(),
                item_index: j,
                name: item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                meta: item.get("meta").cloned().unwrap_or(Value::Null),
            });
        }
    }
    None
}

/// Locates a proposal `system_notice` in `{ws}:sh:{sid}`.
///
/// - `pull_fresh == false` (`inspectProposal`): checks tracked turns first, falling back to
///   bounded backward scan.
/// - `pull_fresh == true` (`decideProposal`): always pulls fresh stream state via
///   `read_mode(runtime)` so sibling proposal decisions made on other devices are preserved
///   in the synthesized `state:` patch and already-decided proposals never re-run side-effects.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn find_roost_notice_in_stream(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    entry_id: &str,
    item_id: &str,
    encrypted: bool,
    pull_fresh: bool,
) -> PortResult<Option<FoundRoostNotice>> {
    let mut roost_opts = session_coord.roost_projection_options();
    roost_opts.encrypted = encrypted;

    if !pull_fresh {
        let (synced, _doc, tracked_roost) = session_coord
            .session_remote_synced_snapshot(sid)
            .unwrap_or((false, None, Vec::new()));
        if synced
            && let Some(hit) =
                find_roost_notice_in_turns(&tracked_roost, entry_id, item_id, &roost_opts)
        {
            return Ok(Some(hit));
        }
    }

    let extract = |outcome: BackwardScanOutcome<FoundRoostNotice>| match outcome {
        BackwardScanOutcome::Found(hit, _) => Some(hit),
        BackwardScanOutcome::ReachedStart(_) | BackwardScanOutcome::Truncated(_) => None,
    };
    if pull_fresh {
        if session_coord.is_remote_configured() {
            let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
            if let Err(err) = pull_room_strict_bounded(
                runtime,
                ns,
                ws,
                sid,
                roost_room,
                encrypted,
                ROOST_RECOVERY_PULL_TIMEOUT_MS,
                "proposal_write_unknown",
            )
            .await
            {
                if err.kind == PortErrorKind::Forbidden {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        normalize_proposal_forbidden_reason(err.message),
                    ));
                }
                return Err(err);
            }
        }
        return match scan_roost_stream_backward(ns, ws, sid, ReadMode::LocalOnly, |turns| {
            find_roost_notice_in_turns(turns, entry_id, item_id, &roost_opts)
        })
        .await
        {
            Ok(outcome) => Ok(extract(outcome)),
            Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
        };
    }

    let mut transient_pull_err: Option<PortError> = None;
    if !runtime.read_only_offline() && runtime.namespace_has_remote(ws) {
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
        match pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            sid,
            roost_room,
            encrypted,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "roost_sync_timeout",
        )
        .await
        {
            Ok(()) => {}
            Err(err) if err.kind == PortErrorKind::Unavailable => {
                // `inspectProposal` (`pull_fresh == false`) may still inspect cached local notices
                // during transient network unavailability while failing closed on E2EE/403; on a
                // cold local miss, propagate `Unavailable` instead of false `proposal_unavailable`.
                transient_pull_err = Some(err);
            }
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    normalize_proposal_forbidden_reason(err.message),
                ));
            }
            Err(err) => return Err(err),
        }
    }
    match scan_roost_stream_backward(ns, ws, sid, ReadMode::LocalOnly, |turns| {
        find_roost_notice_in_turns(turns, entry_id, item_id, &roost_opts)
    })
    .await
    {
        Ok(outcome) => match extract(outcome) {
            Some(found) => Ok(Some(found)),
            None => match transient_pull_err {
                Some(err) => Err(err),
                None => Ok(None),
            },
        },
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Writes and confirms a Roost `state:` patch updating a proposal `system_notice` item's `meta`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_roost_notice_meta(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    notice: &FoundRoostNotice,
    _item_id: &str,
    patch: Value,
    encrypted: bool,
) -> PortResult<()> {
    let mut next_meta = if notice.meta.is_object() {
        notice.meta.clone()
    } else {
        Value::Object(Map::new())
    };
    for (k, v) in patch.as_object().into_iter().flatten() {
        next_meta[k] = v.clone();
    }
    let mut next_entry = notice.entry.clone();
    next_entry["items"][notice.item_index]["meta"] = next_meta;

    if encrypted && !is_valid_encrypted_proposal_outcome_update(&notice.primary_entry, &next_entry)
    {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            "proposal_unavailable",
        ));
    }

    let (writer_seed_b64, owner_hex) = load_roost_writer_identity(runtime).await?;
    let (segment_id, envelope) = build_roost_notice_state_envelope(
        &notice.primary_turn_id,
        notice.latest_state_turn_id.as_deref(),
        &notice.business_id,
        &owner_hex,
        &notice.primary_entry,
        &next_entry,
        notice.item_index,
    )?;
    let key_b64 = roost_binding_key_b64("message", &notice.business_id, &segment_id);
    atomic_write_and_seal_roost_turn(ns, ws, sid, &writer_seed_b64, &key_b64, &envelope).await?;

    confirm_roost_notice_upload(runtime, ns, ws, sid, session_coord).await
}

fn normalize_proposal_forbidden_reason(reason: String) -> String {
    if matches!(
        reason.as_str(),
        "workspace_read_only"
            | "e2ee_upgrade_required"
            | "e2ee_device_revoked"
            | "e2ee_workspace_locked"
            | "e2ee_sealing_held"
            | "roost_input_unsupported"
    ) {
        reason
    } else {
        // Map server-side HTTP 403 / WriteDenied (e.g. role demoted remotely) to
        // `workspace_read_only` (in `PROPOSAL_KNOWN_CODES`) so `proposal_write_error`
        // never degrades a permanent 403 into `proposal_write_unknown`.
        "workspace_read_only".to_string()
    }
}

/// Confirms remote upload of a Roost notice `state:` patch, failing on 403/Terminal or timeout.
pub(crate) async fn confirm_roost_notice_upload(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
) -> PortResult<()> {
    let upload = sync_roost_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        session_coord.is_remote_configured(),
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
        false,
    )
    .await;
    match upload {
        RoostUploadOutcome::Confirmed => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Ok(())
        }
        RoostUploadOutcome::Terminal { reason } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Err(PortError::new(
                PortErrorKind::Forbidden,
                normalize_proposal_forbidden_reason(reason),
            ))
        }
        RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Err(PortError::new(
                PortErrorKind::Forbidden,
                normalize_proposal_forbidden_reason(reason),
            ))
        }
        RoostUploadOutcome::OfflineOrTimeout { .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Err(PortError::new(
                PortErrorKind::Unavailable,
                "proposal_write_unknown",
            ))
        }
    }
}

/// Returns `true` when `current_latest_biz_id` refers to a non-superseded user turn strictly
/// newer than `target_primary_turn_id` in `turns_oldest_first`.
pub(crate) fn is_newer_roost_pointer(
    turns_oldest_first: &[RawRoostTurn],
    current_latest_biz_id: Option<&str>,
    target_primary_turn_id: &str,
    roost_opts: &RoostProjectionOptions,
) -> bool {
    let Some(latest_id) = current_latest_biz_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let mut superseded: HashSet<String> = HashSet::new();
    for turn in turns_oldest_first {
        if let RoostTurnClassification::Supersession { supersedes } =
            classify_raw_roost_turn_with_options(turn, roost_opts)
        {
            superseded.extend(supersedes);
        }
    }
    let Some(target_idx) = turns_oldest_first
        .iter()
        .position(|t| t.turn_id.eq_ignore_ascii_case(target_primary_turn_id))
    else {
        return false;
    };
    for turn in &turns_oldest_first[(target_idx + 1)..] {
        if superseded.contains(&turn.turn_id) {
            continue;
        }
        if let RoostTurnClassification::Primary {
            business_id: Some(biz),
        } = classify_raw_roost_turn_with_options(turn, roost_opts)
            && biz == latest_id
        {
            let role = turn
                .content
                .get("content")
                .and_then(|c| c.get("role"))
                .or_else(|| turn.content.get("role"))
                .and_then(Value::as_str);
            if role == Some("user") {
                return true;
            }
        }
    }
    false
}

/// Looks up `input_id` in `{ws}:sh:{sid}` with optional bounded 5s remote pull and backward
/// paging up to `MAX_ROOST_RAW_PAGES`.
///
/// Offline/failure safety: if `pull_remote == true` fails and the turn is absent locally,
/// propagates the pull error instead of falsely returning `NotFound` (which would cause iOS
/// `OutboxDispatcher` to classify the input as `NotSaved` and duplicate-send).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn lookup_roost_user_turn(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    input_id: &str,
    remote_configured: bool,
    pull_remote: bool,
    encrypted: bool,
) -> PortResult<RoostUserTurnLookup> {
    let mut pull_err: Option<PortError> = None;
    if remote_configured && pull_remote {
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
        if let Err(err) = pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            sid,
            roost_room,
            encrypted,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "roost_recovery_sync_timeout",
        )
        .await
        {
            if err.kind == PortErrorKind::Forbidden {
                return Err(err);
            }
            pull_err = Some(err);
        }
    }

    let local_owner_hex = load_roost_writer_identity(runtime)
        .await
        .ok()
        .map(|(_, owner)| owner.to_ascii_lowercase());
    let roost_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: local_owner_hex.clone(),
        ..Default::default()
    };

    let has_superseded_user_match = |turns: &[RawRoostTurn]| -> bool {
        let mut superseded: HashSet<String> = HashSet::new();
        for turn in turns {
            if let RoostTurnClassification::Supersession { supersedes } =
                classify_raw_roost_turn_with_options(turn, &roost_opts)
            {
                superseded.extend(supersedes);
            }
        }
        turns.iter().any(|turn| {
            if !superseded.contains(&turn.turn_id) {
                return false;
            }
            let RoostTurnClassification::Primary {
                business_id: Some(biz),
            } = classify_raw_roost_turn_with_options(turn, &roost_opts)
            else {
                return false;
            };
            if biz != input_id {
                return false;
            }
            let role = turn
                .content
                .get("content")
                .and_then(|c| c.get("role"))
                .or_else(|| turn.content.get("role"))
                .and_then(Value::as_str);
            role == Some("user")
        })
    };

    let scan_outcome = match scan_roost_stream_backward(ns, ws, sid, ReadMode::LocalOnly, |turns| {
        let (projected, _) = reconstruct_roost_entries_detailed_with_options(turns, &roost_opts);
        let matched = projected.iter().find(|p| {
            p.entry.get("role").and_then(Value::as_str) == Some("user")
                && p.entry.get("id").and_then(Value::as_str) == Some(input_id)
        })?;
        let has_assistant_reply = projected.iter().any(|p| {
            p.entry.get("role").and_then(Value::as_str) == Some("assistant")
                && p.entry.get("userTurnId").and_then(Value::as_str) == Some(input_id)
        });
        Some((
            matched.primary_turn_id.clone(),
            matched.primary_owner_hex.clone(),
            matched.entry.clone(),
            has_assistant_reply,
        ))
    })
    .await
    {
        Ok(outcome) => outcome,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };

    let ((primary_turn_id, primary_owner_hex, entry, has_assistant_reply), turns_oldest_first) =
        match scan_outcome {
            BackwardScanOutcome::Found(hit, turns_oldest_first) => (hit, turns_oldest_first),
            BackwardScanOutcome::ReachedStart(all_turns) => {
                if has_superseded_user_match(&all_turns) {
                    return Ok(RoostUserTurnLookup::Superseded);
                }
                if let Some(err) = pull_err {
                    return Err(err);
                }
                return Ok(RoostUserTurnLookup::NotFound);
            }
            BackwardScanOutcome::Truncated(all_turns) => {
                if has_superseded_user_match(&all_turns) {
                    return Ok(RoostUserTurnLookup::Superseded);
                }
                if let Some(err) = pull_err {
                    return Err(err);
                }
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "roost_recovery_scan_incomplete",
                ));
            }
        };

    let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
    let authored_locally = local_owner_hex.as_deref() == Some(primary_owner_hex.as_str());
    let server_already_acknowledged = has_assistant_reply
        || matches!(
            status,
            "handled" | "failed" | "canceled" | "processing" | "seen"
        );

    if remote_configured
        && authored_locally
        && !server_already_acknowledged
        && (pull_err.is_some() || roost_stream_has_pending_outbox_or_block(ns, ws, sid).await)
    {
        return Ok(RoostUserTurnLookup::PendingUpload {
            entry,
            primary_turn_id,
            turns_oldest_first,
        });
    }

    Ok(RoostUserTurnLookup::Confirmed {
        entry,
        primary_turn_id,
        has_assistant_reply,
        turns_oldest_first,
    })
}

/// Returns `true` when `input_id` is already sealed in the local `{ws}:sh:{sid}` room with an
/// unconfirmed local pending upload (read-only check; zero remote writes or `:meta` mutations).
/// Used when `retryPendingInput`'s strict `:meta` sync hits a transient 503 outage.
pub(crate) async fn is_local_pending_roost_upload(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    input_id: &str,
    encrypted: bool,
) -> PortResult<bool> {
    if !roost_stream_has_pending_outbox_or_block(ns, ws, sid).await {
        return Ok(false);
    }
    let found =
        lookup_roost_user_turn(runtime, ns, ws, sid, input_id, true, false, encrypted).await?;
    Ok(matches!(found, RoostUserTurnLookup::PendingUpload { .. }))
}

/// Reconciles an uncertain Roost input across `{ws}:sh:{sid}`, `:s:<sid>` `mq`, and `:meta`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn retry_roost_pending_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    meta_fields: &BTreeMap<String, Value>,
    input_id: &str,
    encrypted: bool,
) -> PortResult<RetryPendingInputState> {
    let remote_configured = session_coord.is_remote_configured();
    let initial = lookup_roost_user_turn(
        runtime,
        ns,
        ws,
        sid,
        input_id,
        remote_configured,
        remote_configured,
        encrypted,
    )
    .await?;

    let fresh_meta = load_session_meta_fields_cas(runtime, ws, sid)
        .await
        .map(|(_, m)| m)
        .unwrap_or_else(|_| meta_fields.clone());
    if meta_marks_missing_history(&fresh_meta, input_id) {
        session_coord.clear_uncertain_input(sid, input_id);
        session_coord.flush_session_now(sid);
        return Ok(RetryPendingInputState::Terminal);
    }

    if let Some(state) = classify_roost_recovery_lookup(
        runtime,
        ws,
        ns,
        sid,
        session_coord,
        &fresh_meta,
        input_id,
        remote_configured,
        encrypted,
        initial,
    )
    .await?
    {
        return Ok(state);
    }

    // Check control doc `mq` with strict remote pull before reading locally so transient remote
    // errors or blocked rooms never degrade into a false `NotSaved`.
    let doc = session_doc(ns, sid);
    if remote_configured {
        pull_room_strict_bounded(
            runtime,
            ns,
            ws,
            sid,
            RoomKey::doc(session_doc_id(sid)),
            encrypted,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "roost_recovery_sync_timeout",
        )
        .await?;
    }
    let (_, root_val) = read_session_doc_root(&doc, ReadMode::LocalOnly).await?;
    let mq = root_val
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let in_mq = mq
        .iter()
        .enumerate()
        .any(|(idx, item)| mq_item_matches_id(item, idx, input_id));
    if in_mq {
        let now_ms = now_epoch_ms(runtime);
        publish_send_meta_cas(runtime, ws, ns, sid, input_id, now_ms, false).await?;
        if remote_configured {
            drop(
                tokio::time::timeout(
                    Duration::from_millis(ROOST_RECOVERY_PULL_TIMEOUT_MS),
                    ns.sync_rooms(vec![RoomKey::meta()], Some(DEFAULT_REMOTE_ID), false),
                )
                .await,
            );
        }
        session_coord.clear_uncertain_input(sid, input_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(RetryPendingInputState::Queued);
    }

    // Re-check Roost once when online to close any concurrent daemon `mq -> :sh:` promotion race.
    if remote_configured {
        let second =
            lookup_roost_user_turn(runtime, ns, ws, sid, input_id, true, true, encrypted).await?;
        let after_meta = load_session_meta_fields_cas(runtime, ws, sid)
            .await
            .map(|(_, m)| m)
            .unwrap_or(fresh_meta);
        if meta_marks_missing_history(&after_meta, input_id) {
            session_coord.clear_uncertain_input(sid, input_id);
            session_coord.flush_session_now(sid);
            return Ok(RetryPendingInputState::Terminal);
        }
        if let Some(state) = classify_roost_recovery_lookup(
            runtime,
            ws,
            ns,
            sid,
            session_coord,
            &after_meta,
            input_id,
            remote_configured,
            encrypted,
            second,
        )
        .await?
        {
            return Ok(state);
        }
    }

    session_coord.clear_uncertain_input(sid, input_id);
    session_coord.flush_session_now(sid);
    Ok(RetryPendingInputState::NotSaved)
}

#[allow(clippy::too_many_arguments)]
async fn classify_roost_recovery_lookup(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    meta_fields: &BTreeMap<String, Value>,
    input_id: &str,
    remote_configured: bool,
    encrypted: bool,
    lookup: RoostUserTurnLookup,
) -> PortResult<Option<RetryPendingInputState>> {
    let (entry, primary_turn_id, has_assistant_reply, turns_oldest_first) = match lookup {
        RoostUserTurnLookup::NotFound => return Ok(None),
        RoostUserTurnLookup::Superseded => {
            session_coord.clear_uncertain_input(sid, input_id);
            session_coord.flush_session_now(sid);
            return Ok(Some(RetryPendingInputState::Terminal));
        }
        RoostUserTurnLookup::PendingUpload {
            entry,
            primary_turn_id,
            turns_oldest_first,
        } => {
            let upload = sync_roost_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
                false,
            )
            .await;
            match upload {
                RoostUploadOutcome::Confirmed => {
                    (entry, primary_turn_id, false, turns_oldest_first)
                }
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                    return Err(PortError::new(PortErrorKind::Forbidden, reason));
                }
                RoostUploadOutcome::OfflineOrTimeout { .. } => {
                    // Keep `uncertain_input` intact and never publish `:meta` `latestUserMsgId`
                    // before remote upload of `{ws}:sh:{sid}` is confirmed.
                    return Ok(Some(RetryPendingInputState::Pending));
                }
            }
        }
        RoostUserTurnLookup::Confirmed {
            entry,
            primary_turn_id,
            has_assistant_reply,
            turns_oldest_first,
        } => (
            entry,
            primary_turn_id,
            has_assistant_reply,
            turns_oldest_first,
        ),
    };

    let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
    if matches!(status, "handled" | "failed" | "canceled") || has_assistant_reply {
        session_coord.clear_uncertain_input(sid, input_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Some(RetryPendingInputState::Settled));
    }
    if matches!(status, "processing" | "pending_apply") {
        // `processing` is already running and `pending_apply` steer turns must NEVER overwrite
        // `:meta` `latestUserMsgId`.
        session_coord.clear_uncertain_input(sid, input_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Some(RetryPendingInputState::Accepted));
    }

    if matches!(status, "pending" | "seen") {
        let mut roost_opts = session_coord.roost_projection_options();
        roost_opts.encrypted = encrypted;
        let current_latest = trimmed_str(meta_fields.get("latestUserMsgId"));
        if current_latest.as_deref() != Some(input_id)
            && !is_newer_roost_pointer(
                &turns_oldest_first,
                current_latest.as_deref(),
                &primary_turn_id,
                &roost_opts,
            )
        {
            let now_ms = now_epoch_ms(runtime);
            publish_send_meta_cas(runtime, ws, ns, sid, input_id, now_ms, true).await?;
            if remote_configured {
                drop(
                    tokio::time::timeout(
                        Duration::from_millis(ROOST_RECOVERY_PULL_TIMEOUT_MS),
                        ns.sync_rooms(vec![RoomKey::meta()], Some(DEFAULT_REMOTE_ID), false),
                    )
                    .await,
                );
            }
        }

        let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
        if !machine_id.is_empty()
            && let Ok(reply) = best_effort_feature_rpc(
                runtime,
                ws,
                &machine_id,
                "session/dispatch-turn",
                json!({
                    "sessionId": sid.0,
                    "userTurnId": input_id,
                    "userId": trimmed_str(entry.get("userId")),
                    "timestamp": trimmed_str(entry.get("timestamp")),
                    "inputConfig": entry.get("inputConfig").cloned().unwrap_or(Value::Null),
                }),
            )
            .await
            && reply.get("accepted").and_then(Value::as_bool) == Some(true)
        {
            session_coord.mark_rpc_delivered(sid, input_id.to_string());
        }
    }

    session_coord.clear_uncertain_input(sid, input_id);
    drop(session_coord.refresh_session(sid, false, true).await);
    Ok(Some(RetryPendingInputState::Accepted))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_mobile_projection::roost_history::reconstruct_roost_entries_with_options;

    fn sample_turn(turn_id: &str, owner_hex: &str, content: Value) -> RawRoostTurn {
        RawRoostTurn {
            turn_id: turn_id.to_string(),
            owner_hex: owner_hex.to_string(),
            next_seq: 1,
            sealed: true,
            sealed_hash: Some("ee".repeat(32)),
            body_verified: true,
            hash_verified: true,
            parents: Vec::new(),
            content,
        }
    }

    #[test]
    fn notice_state_patch_envelope_reconstructs_and_passes_encrypted_proposal_guard() {
        let daemon_owner = "11".repeat(32);
        let client_owner = "22".repeat(32);
        let primary_tid = "aa".repeat(16);

        let primary_entry = json!({
            "id": "sys-notice-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:00.000Z",
            "items": [
                {
                    "type": "system_notice",
                    "itemId": "n-role-1",
                    "name": "agent_role_proposal",
                    "meta": {
                        "roleId": "role-1",
                        "requesterUserId": "u1",
                        "command": { "action": "save", "role": { "id": "role-1", "name": "Dev" } }
                    }
                },
                {
                    "type": "system_notice",
                    "itemId": "n-sched-1",
                    "name": "schedule_proposal",
                    "meta": {
                        "proposalId": "prop-1",
                        "title": "Daily"
                    }
                }
            ]
        });

        // First decide item 0 (`saved`).
        let mut after_first = primary_entry.clone();
        after_first["items"][0]["meta"]["outcome"] = json!("saved");
        assert!(is_valid_encrypted_proposal_outcome_update(
            &primary_entry,
            &after_first
        ));
        let (seg1, env1) = build_roost_notice_state_envelope(
            &primary_tid,
            None,
            "sys-notice-1",
            &client_owner,
            &primary_entry,
            &after_first,
            0,
        )
        .expect("build first notice state patch");
        assert!(seg1.starts_with(&format!("state:{primary_tid}:{client_owner}:notice-")));
        assert_eq!(env1["lodyHistory"]["version"], json!("1"));
        assert_eq!(env1["content"]["format"], json!("lody-message-state"));
        assert_eq!(env1["content"]["version"], json!(1));
        assert_eq!(env1["content"]["primaryTurnId"], json!(primary_tid));

        // Now decide sibling item 1 (`created` + `scheduleId`) and verify item 0's outcome stays!
        let mut after_second = after_first.clone();
        after_second["items"][1]["meta"]["outcome"] = json!("created");
        after_second["items"][1]["meta"]["scheduleId"] = json!("sched-42");
        assert!(is_valid_encrypted_proposal_outcome_update(
            &primary_entry,
            &after_second
        ));
        let (seg2, env2) = build_roost_notice_state_envelope(
            &primary_tid,
            Some(&"bb".repeat(16)),
            "sys-notice-1",
            &client_owner,
            &primary_entry,
            &after_second,
            1,
        )
        .expect("build second notice state patch");
        assert_ne!(seg1, seg2);

        let raw_turns = vec![
            sample_turn(
                &primary_tid,
                &daemon_owner,
                build_lody_message_envelope("sys-notice-1", "primary", &primary_entry),
            ),
            sample_turn(&"bb".repeat(16), &client_owner, env1),
            sample_turn(&"cc".repeat(16), &client_owner, env2),
        ];
        let opts = RoostProjectionOptions {
            encrypted: true,
            local_owner_hex: Some(client_owner),
            ..Default::default()
        };
        let entries = reconstruct_roost_entries_with_options(&raw_turns, &opts);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["items"][0]["meta"]["outcome"], json!("saved"));
        assert_eq!(entries[0]["items"][1]["meta"]["outcome"], json!("created"));
        assert_eq!(
            entries[0]["items"][1]["meta"]["scheduleId"],
            json!("sched-42")
        );
    }

    #[test]
    fn deterministic_notice_suffix_is_idempotent_across_key_order_and_tracks_base_state() {
        let p_a = vec![json!({
            "kind": "set",
            "path": [{ "key": "items" }, { "index": 0 }, { "key": "meta" }],
            "contentJson": serde_json::to_string(&canonicalize_json(&json!({
                "outcome": "created",
                "scheduleId": "s-1"
            }))).unwrap()
        })];
        let p_b = vec![json!({
            "kind": "set",
            "path": [{ "key": "items" }, { "index": 0 }, { "key": "meta" }],
            "contentJson": serde_json::to_string(&canonicalize_json(&json!({
                "scheduleId": "s-1",
                "outcome": "created"
            }))).unwrap()
        })];
        let a = deterministic_notice_state_suffix(None, &p_a);
        let b = deterministic_notice_state_suffix(None, &p_b);
        assert_eq!(a, b);
        assert!(a.starts_with("notice-"));
        assert_eq!(a.len(), "notice-".len() + 16);

        // Observing a newer peer sibling state turn must mint a distinct suffix so retries do
        // not silently no-op on a stale `CreateOnce` receipt.
        let c = deterministic_notice_state_suffix(Some(&"bb".repeat(16)), &p_a);
        assert_ne!(a, c);
    }

    #[test]
    fn is_newer_roost_pointer_detects_newer_user_turn_and_ignores_superseded() {
        let owner = "11".repeat(32);
        let tid_old = "01".repeat(16);
        let tid_new = "02".repeat(16);
        let tid_sup = "03".repeat(16);

        let old_user = sample_turn(
            &tid_old,
            &owner,
            build_lody_message_envelope(
                "turn-old",
                "primary",
                &json!({ "id": "turn-old", "role": "user", "status": "pending" }),
            ),
        );
        let new_user = sample_turn(
            &tid_new,
            &owner,
            build_lody_message_envelope(
                "turn-new",
                "primary",
                &json!({ "id": "turn-new", "role": "user", "status": "pending" }),
            ),
        );
        let opts = RoostProjectionOptions::default();

        assert!(is_newer_roost_pointer(
            &[old_user.clone(), new_user.clone()],
            Some("turn-new"),
            &tid_old,
            &opts
        ));
        assert!(!is_newer_roost_pointer(
            &[old_user.clone(), new_user.clone()],
            Some("turn-old"),
            &tid_new,
            &opts
        ));

        // If `turn-new` was superseded, it no longer blocks repairing `turn-old`.
        let sup_turn = RawRoostTurn {
            turn_id: tid_sup,
            owner_hex: owner,
            next_seq: 1,
            sealed: true,
            sealed_hash: Some("dd".repeat(32)),
            body_verified: true,
            hash_verified: true,
            parents: vec![(tid_new.clone(), "ff".repeat(32))],
            content: json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "supersession",
                    "businessId": "edit-1",
                    "segmentId": "supersession",
                },
                "content": {
                    "version": "1",
                    "supersedes": [tid_new],
                },
                "attachments": [],
            }),
        };
        assert!(!is_newer_roost_pointer(
            &[old_user, new_user, sup_turn],
            Some("turn-new"),
            &tid_old,
            &opts
        ));
    }

    #[test]
    fn find_roost_permission_supports_both_tool_call_and_standalone_items() {
        let owner = "11".repeat(32);
        let standalone = sample_turn(
            &"01".repeat(16),
            &owner,
            build_lody_message_envelope(
                "asst-1",
                "primary",
                &json!({
                    "id": "asst-1",
                    "role": "assistant",
                    "items": [{
                        "type": "permission_request",
                        "itemId": "perm-item-1",
                        "requestId": "req-standalone",
                        "options": [{ "optionId": "allow", "name": "Allow" }]
                    }]
                }),
            ),
        );
        let found = find_roost_permission_turn(
            &[standalone],
            Some("asst-1"),
            Some("perm-item-1"),
            "req-standalone",
            &RoostProjectionOptions::default(),
        )
        .expect("standalone permission_request must match");
        assert_eq!(found.assistant_id, "asst-1");
        assert_eq!(found.request["requestId"], json!("req-standalone"));
    }

    #[test]
    fn find_roost_notice_in_turns_picks_authoritative_primary_over_later_duplicate_in_encrypted_mode()
     {
        let daemon_owner = "11".repeat(32);
        let spoof_owner = "99".repeat(32);
        let auth_tid = "aa".repeat(16);
        let dup_tid = "bb".repeat(16);

        let auth_entry = json!({
            "id": "sys-dup-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:00.000Z",
            "items": [{
                "type": "system_notice",
                "itemId": "item-1",
                "name": "agent_role_proposal",
                "meta": { "roleId": "r-auth", "requesterUserId": "u1", "command": {} }
            }]
        });
        let dup_entry = json!({
            "id": "sys-dup-1",
            "role": "system",
            "timestamp": "2026-12-18T00:00:01.000Z",
            "items": [{
                "type": "system_notice",
                "itemId": "item-1",
                "name": "agent_role_proposal",
                "meta": { "roleId": "r-spoof", "requesterUserId": "u1", "command": {} }
            }]
        });

        let turns = vec![
            sample_turn(
                &auth_tid,
                &daemon_owner,
                build_lody_message_envelope("sys-dup-1", "primary", &auth_entry),
            ),
            sample_turn(
                &dup_tid,
                &spoof_owner,
                build_lody_message_envelope("sys-dup-1", "primary", &dup_entry),
            ),
        ];
        let opts = RoostProjectionOptions {
            encrypted: true,
            local_owner_hex: Some("22".repeat(32)),
            ..Default::default()
        };
        let found = find_roost_notice_in_turns(&turns, "sys-dup-1", "item-1", &opts)
            .expect("must locate authoritative primary");
        assert_eq!(found.primary_turn_id, auth_tid);
        assert_eq!(found.meta["roleId"], json!("r-auth"));
        assert_eq!(
            found.primary_entry["items"][0]["meta"]["roleId"],
            json!("r-auth")
        );
    }

    #[test]
    fn detailed_projection_keeps_live_primary_when_later_duplicate_is_superseded() {
        let owner = "11".repeat(32);
        let live_tid = "01".repeat(16);
        let dup_tid = "02".repeat(16);
        let sup_tid = "03".repeat(16);

        let live = sample_turn(
            &live_tid,
            &owner,
            build_lody_message_envelope(
                "turn-dup",
                "primary",
                &json!({
                    "id": "turn-dup",
                    "role": "user",
                    "status": "pending",
                    "timestamp": "2026-12-18T00:00:00.000Z",
                }),
            ),
        );
        let dup = sample_turn(
            &dup_tid,
            &"22".repeat(32),
            build_lody_message_envelope(
                "turn-dup",
                "primary",
                &json!({
                    "id": "turn-dup",
                    "role": "user",
                    "status": "pending",
                    "timestamp": "2026-12-18T00:00:01.000Z",
                }),
            ),
        );
        let sup = RawRoostTurn {
            turn_id: sup_tid,
            owner_hex: "22".repeat(32),
            next_seq: 1,
            sealed: true,
            sealed_hash: Some("cc".repeat(32)),
            body_verified: true,
            hash_verified: true,
            parents: vec![(dup_tid.clone(), "dd".repeat(32))],
            content: json!({
                "lodyHistory": {
                    "version": "1",
                    "kind": "supersession",
                    "businessId": "sup-dup",
                    "segmentId": "supersession",
                },
                "content": { "version": "1", "supersedes": [dup_tid] },
                "attachments": [],
            }),
        };

        let opts = RoostProjectionOptions {
            encrypted: true,
            local_owner_hex: Some(owner.clone()),
            ..Default::default()
        };
        let (projected, superseded) =
            reconstruct_roost_entries_detailed_with_options(&[live, dup, sup], &opts);
        assert_eq!(projected.len(), 1);
        assert_eq!(projected[0].primary_turn_id, live_tid);
        assert_eq!(projected[0].primary_owner_hex, owner);
        assert!(!superseded.contains(&live_tid));
    }

    #[test]
    fn projected_permission_item_ids_match_roost_and_loro_and_merge_sibling_tool_call_for_signing()
    {
        use lody_mobile_projection::{
            SessionProjectionInput, SessionProjectionTracker, project_session_snapshot,
        };
        use std::collections::HashMap;

        let owner = "11".repeat(32);

        // Counterexample (A): Canonical assistant entry with sibling `tool_call` (idx 0) +
        // `text` (idx 1) + standalone `permission_request` (idx 2) sharing `toolCallId: "tc-1"`.
        let entry_a = json!({
            "id": "a-ts-1",
            "role": "assistant",
            "timestamp": "2026-12-18T00:00:00.000Z",
            "items": [
                {
                    "type": "tool_call",
                    "toolCallId": "tc-1",
                    "title": "Edit config",
                    "kind": "edit",
                    "status": "pending",
                    "content": [{ "type": "diff", "path": "src/app.ts", "oldText": null, "newText": "export const x = 1;" }],
                    "locations": [{ "path": "src/app.ts", "line": 1 }],
                    "rawInput": { "file": "src/app.ts", "line": null }
                },
                { "type": "text", "text": "Requesting permission..." },
                {
                    "type": "permission_request",
                    "requestId": "req-1",
                    "toolCallId": "tc-1",
                    "kind": "permission_request",
                    "title": "Edit config",
                    "options": [{ "optionId": "allow", "name": "Allow" }],
                    "_meta": { "claudeCode": { "toolName": "Edit" } }
                }
            ]
        });
        let turn_a = sample_turn(
            &"aa".repeat(16),
            &owner,
            build_lody_message_envelope("a-ts-1", "primary", &entry_a),
        );

        // Run real `project_session_snapshot` in Roost mode and read the EXACT projected itemId.
        let mut tracker_roost = SessionProjectionTracker::default();
        let empty_receipts = HashMap::new();
        let empty_delivered = HashSet::new();
        let roost_snap = project_session_snapshot(
            &mut tracker_roost,
            SessionProjectionInput {
                doc: None,
                roost_turns: std::slice::from_ref(&turn_a),
                roost_options: RoostProjectionOptions::default(),
                session_meta: None,
                presence_live_status: None,
                status: "live",
                reason: None,
                synced: true,
                history_loading: false,
                roost_has_more: Some(false),
                roost_total_billable_user_turns: None,
                last_known_user_mcp_server_ids: None,
                history_sync: None,
                history_start: None,
                history_anchor_id: None,
                steer_receipts: &empty_receipts,
                rpc_delivered_turns: &empty_delivered,
                context_window: None,
                model_id: None,
                model_label: None,
            },
        );
        let projected_item_id_a = roost_snap.envelope.entries[0]["items"][2]["itemId"]
            .as_str()
            .expect("projected itemId")
            .to_string();
        assert_eq!(projected_item_id_a, "tc-1#idx:a-ts-1:2");

        // P1-5A + P1-6B (Roost): `find_roost_permission_turn` MUST match `"tc-1#idx:a-ts-1:2"`
        // AND merge sibling `tool_call` fields into `found.item` before `SIGN_PERMISSION_RESPONSE`.
        let found_a = find_roost_permission_turn(
            std::slice::from_ref(&turn_a),
            Some("a-ts-1"),
            Some(&projected_item_id_a),
            "req-1",
            &RoostProjectionOptions::default(),
        )
        .expect("Roost must match deduplicated projected itemId tc-1#idx:a-ts-1:2");
        assert_eq!(found_a.assistant_id, "a-ts-1");
        assert_eq!(found_a.item["type"], "tool_call");
        assert_eq!(found_a.item["kind"], "edit");
        assert_eq!(found_a.item["title"], "Edit config");
        assert_eq!(
            found_a.item["rawInput"],
            json!({ "file": "src/app.ts", "line": null })
        );
        assert_eq!(
            found_a.item["locations"],
            json!([{ "path": "src/app.ts", "line": 1 }])
        );
        assert_eq!(found_a.item["permissionRequest"]["requestId"], "req-1");
        assert_eq!(
            found_a.item["permissionRequest"]["_meta"],
            json!({ "claudeCode": { "toolName": "Edit" } })
        );

        // Binding & response content of merged `found_a.item` MUST equal the canonical merged
        // `tool_call` + `permissionRequest` object (matching TS `mergeToolCallWithPermission`).
        let expected_merged_tc = json!({
            "type": "tool_call",
            "toolCallId": "tc-1",
            "title": "Edit config",
            "kind": "edit",
            "content": [{ "type": "diff", "path": "src/app.ts", "oldText": null, "newText": "export const x = 1;" }],
            "locations": [{ "path": "src/app.ts", "line": 1 }],
            "rawInput": { "file": "src/app.ts", "line": null },
            "permissionRequest": {
                "requestId": "req-1",
                "options": [{ "optionId": "allow", "name": "Allow" }],
                "_meta": { "claudeCode": { "toolName": "Edit" } }
            }
        });
        let outcome = json!({ "outcome": "selected", "optionId": "allow" });
        let actual_prompt = lody_core::permission_prompt_binding(&found_a.item).expect("binding");
        let expected_prompt =
            lody_core::permission_prompt_binding(&expected_merged_tc).expect("expected binding");
        assert_eq!(actual_prompt, expected_prompt);
        // Exact canonical output verified against live Node 24 TS `packages/shared/src/e2ee-execution-intent.ts`:
        let expected_ts_content = r#"{"outcome":{"optionId":"allow","outcome":"selected"},"prompt":{"_meta":{"claudeCode":{"toolName":"Edit"}},"content":[{"newText":"export const x = 1;","oldText":null,"path":"src/app.ts","type":"diff"}],"kind":"edit","locations":[{"line":1,"path":"src/app.ts"}],"options":[{"name":"Allow","optionId":"allow"}],"rawInput":{"file":"src/app.ts","line":null},"title":"Edit config","toolCallId":"tc-1"},"v":1}"#;
        assert_eq!(
            lody_core::permission_response_content(&outcome, &actual_prompt).unwrap(),
            expected_ts_content
        );
        assert_eq!(
            lody_core::permission_response_content(&outcome, &expected_prompt).unwrap(),
            expected_ts_content
        );

        // P1-5A + P1-6B (Loro): `project_session_snapshot` on Loro doc -> `find_loro_permission_item`
        let mut tracker_loro = SessionProjectionTracker::default();
        let loro_doc_a = json!({ "history": [entry_a.clone()] });
        let loro_snap_a = project_session_snapshot(
            &mut tracker_loro,
            SessionProjectionInput {
                doc: Some(&loro_doc_a),
                roost_turns: &[],
                roost_options: RoostProjectionOptions::default(),
                session_meta: None,
                presence_live_status: None,
                status: "live",
                reason: None,
                synced: true,
                history_loading: false,
                roost_has_more: None,
                roost_total_billable_user_turns: None,
                last_known_user_mcp_server_ids: None,
                history_sync: None,
                history_start: None,
                history_anchor_id: None,
                steer_receipts: &empty_receipts,
                rpc_delivered_turns: &empty_delivered,
                context_window: None,
                model_id: None,
                model_label: None,
            },
        );
        let loro_item_id_a = loro_snap_a.envelope.entries[0]["items"][2]["itemId"]
            .as_str()
            .expect("loro itemId")
            .to_string();
        assert_eq!(loro_item_id_a, "tc-1#idx:0:2");
        let (h_idx, i_idx, is_standalone, perm_a) = find_loro_permission_item(
            std::slice::from_ref(&entry_a),
            Some("a-ts-1"),
            Some(&loro_item_id_a),
            "req-1",
        )
        .expect("Loro must match deduplicated standalone permission itemId");
        assert_eq!((h_idx, i_idx, is_standalone), (0, 2, true));
        assert_eq!(perm_a["requestId"], "req-1");
        let loro_merged = merge_standalone_permission_prompt_item(
            entry_a["items"].as_array().unwrap(),
            &entry_a["items"][i_idx],
        );
        assert_eq!(
            lody_core::permission_prompt_binding(&loro_merged).unwrap(),
            expected_prompt
        );

        // Counterexample (B): Standalone `permission_request` WITHOUT `toolCallId` (carrying
        // `"itemId": "perm-503"`): `summarize_item` emits `"idx:asst-503:0"` (Roost) / `"idx:0:0"` (Loro).
        let entry_b = json!({
            "id": "asst-503",
            "role": "assistant",
            "timestamp": "2026-12-18T00:00:01.000Z",
            "items": [{
                "type": "permission_request",
                "itemId": "perm-503",
                "requestId": "req-503",
                "options": [{ "optionId": "allow", "name": "Allow" }]
            }]
        });
        let turn_b = sample_turn(
            &"bb".repeat(16),
            &owner,
            build_lody_message_envelope("asst-503", "primary", &entry_b),
        );
        let mut tracker_b_roost = SessionProjectionTracker::default();
        let roost_snap_b = project_session_snapshot(
            &mut tracker_b_roost,
            SessionProjectionInput {
                doc: None,
                roost_turns: std::slice::from_ref(&turn_b),
                roost_options: RoostProjectionOptions::default(),
                session_meta: None,
                presence_live_status: None,
                status: "live",
                reason: None,
                synced: true,
                history_loading: false,
                roost_has_more: Some(false),
                roost_total_billable_user_turns: None,
                last_known_user_mcp_server_ids: None,
                history_sync: None,
                history_start: None,
                history_anchor_id: None,
                steer_receipts: &empty_receipts,
                rpc_delivered_turns: &empty_delivered,
                context_window: None,
                model_id: None,
                model_label: None,
            },
        );
        let projected_item_id_b = roost_snap_b.envelope.entries[0]["items"][0]["itemId"]
            .as_str()
            .expect("projected itemId b")
            .to_string();
        assert_eq!(projected_item_id_b, "idx:asst-503:0");
        let found_b = find_roost_permission_turn(
            std::slice::from_ref(&turn_b),
            Some("asst-503"),
            Some(&projected_item_id_b),
            "req-503",
            &RoostProjectionOptions::default(),
        )
        .expect("Roost must match fallback projected itemId idx:asst-503:0");
        assert_eq!(found_b.assistant_id, "asst-503");
        assert_eq!(found_b.request["requestId"], "req-503");

        let mut tracker_b_loro = SessionProjectionTracker::default();
        let loro_doc_b = json!({ "history": [entry_b.clone()] });
        let loro_snap_b = project_session_snapshot(
            &mut tracker_b_loro,
            SessionProjectionInput {
                doc: Some(&loro_doc_b),
                roost_turns: &[],
                roost_options: RoostProjectionOptions::default(),
                session_meta: None,
                presence_live_status: None,
                status: "live",
                reason: None,
                synced: true,
                history_loading: false,
                roost_has_more: None,
                roost_total_billable_user_turns: None,
                last_known_user_mcp_server_ids: None,
                history_sync: None,
                history_start: None,
                history_anchor_id: None,
                steer_receipts: &empty_receipts,
                rpc_delivered_turns: &empty_delivered,
                context_window: None,
                model_id: None,
                model_label: None,
            },
        );
        let loro_item_id_b = loro_snap_b.envelope.entries[0]["items"][0]["itemId"]
            .as_str()
            .expect("loro itemId b")
            .to_string();
        assert_eq!(loro_item_id_b, "idx:0:0");
        let (h_b, i_b, standalone_b, perm_b) = find_loro_permission_item(
            std::slice::from_ref(&entry_b),
            Some("asst-503"),
            Some(&loro_item_id_b),
            "req-503",
        )
        .expect("Loro must match fallback projected itemId idx:0:0");
        assert_eq!((h_b, i_b, standalone_b), (0, 0, true));
        assert_eq!(perm_b["requestId"], "req-503");
    }
}
