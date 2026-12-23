//! Roost-backed permission responses, proposal notice state patches, and pending input recovery.
//!
//! Keeps `turns.rs` and `session.rs` well below the `lody-arch-check` file-size ceiling while
//! enforcing Invariants 1, 2, 3, 6, and 7 across:
//! - `respondPermission`: index-backed cross-page anti-hijack lookup, `invalid_option` validation,
//!   single-batch atomic `CreateOnce` + `SealOnce`, replay conflict detection, and fail-closed
//!   bounded upload confirmation.
//! - `inspectProposal` / `decideProposal`: index-backed cross-page anti-hijack notice lookup,
//!   `lody-message-state` v1 `state:` patch synthesis validated against
//!   `is_valid_encrypted_proposal_outcome_update`, atomic write + seal, and fail-closed upload ACK.
//! - `retryPendingInput`: index-backed `lookup_roost_user_turn` with bounded remote pull (never
//!   returning `NotSaved` on pull failure), pending-upload push recovery, CAS-monotonic `:meta`
//!   dispatch-pointer update, fail-closed `:meta` / `:s:<sid>` upload confirmation, and
//!   `mq -> :sh:` promotion re-check.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use lody_mobile_projection::roost_history::{
    RawRoostTurn, RoostProjectionOptions, is_valid_encrypted_proposal_outcome_update,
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

use super::roost_upload_confirm::{RoostPendingUploadTracker, confirm_decision_upload};
use super::roost_write::{
    AtomicRoostWriteResult, ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUploadOutcome,
    atomic_write_and_seal_roost_turn, build_lody_message_envelope, confirm_room_upload_bounded,
    load_roost_writer_identity, publish_roost_latest_user_msg_cas, roost_binding_key_b64,
    session_roost_and_doc_rooms,
};
use super::turns::{publish_send_meta_cas, same_permission_outcome};
use super::turns_helpers::{
    classify_missing_retry_input_from_meta, meta_fields_retire_retry_input, meta_steer_turn_status,
};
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
use crate::roost_index_client::{
    McTurnKind, clear_room_unconfirmed_uploads_matching, ensure_client_roost_index_caught_up,
    load_suppressed_turn_ids, read_biz_entries_batch, read_perm_turn_ids_for_assistants,
    read_reply_turn_ids_for_users, read_state_turn_ids_for_primaries, read_turn_entries_batch,
    resolve_authoritative_primary_turn_ids, scan_turn_entries,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_recovery::find_workspace_remote_status;
use crate::session_sync_roost::{
    RoostBlockedSyncDecision, RoostReadError, classify_blocked_sync_decision_for_rooms,
    fetch_roost_turns_batch,
};

/// Bounded wait budget for remote Roost pull during `retryPendingInput` recovery.
pub(crate) const ROOST_RECOVERY_PULL_TIMEOUT_MS: u64 = 5_000;

const INDEX_SCAN_PAGE_LIMIT: usize = 64;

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
    /// Physical head including locally sealed decisions awaiting confirmation.
    pub raw_latest_state_turn_id: Option<String>,
    /// Includes segments omitted from the visible projection.
    pub raw_used_segments: Vec<String>,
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
    },
    /// Sealed locally in Roost by this writer, but outbox upload has not yet been confirmed.
    PendingUpload {
        entry: Value,
        primary_turn_id: String,
    },
    /// A local nonterminal row cannot establish delivery while the remote pull failed.
    UnverifiedPullFailed,
    /// Primary Roost turn exists but was superseded by a sealed `supersession` turn.
    Superseded,
    /// Absent from the session's Roost stream.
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
                    ns.set_receive_halted(true);
                    return Err(RoostReadError::ReceiveHalted);
                }
                Err(raw) => {
                    let is_http_403 = is_streams_http_403_client_err(&raw);
                    let mapped = map_client_err(raw);
                    if is_http_403 || mapped.kind == PortErrorKind::Forbidden {
                        if ns.is_receive_halted() {
                            return Err(RoostReadError::ReceiveHalted);
                        }
                        let reason = super::roost_access::resolve_read_forbidden_reason(
                            runtime,
                            ws,
                            &mapped.message,
                        )
                        .await;
                        return Err(RoostReadError::Port(PortError::new(
                            PortErrorKind::Forbidden,
                            reason,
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
                    if ns.is_receive_halted() {
                        return Err(RoostReadError::ReceiveHalted);
                    }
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
                        super::roost_access::CustodyVerdict::Active(
                            crate::e2ee::E2eeStateV2::AwaitingKeys { .. },
                        ) => {
                            return Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Forbidden,
                                "e2ee_workspace_locked",
                            )));
                        }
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
                        RoostBlockedSyncDecision::Terminal { reason, .. } => {
                            let canonical = super::roost_access::resolve_read_forbidden_reason(
                                runtime, ws, &reason,
                            )
                            .await;
                            Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Forbidden,
                                canonical,
                            )))
                        }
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
                    if ns.is_receive_halted() {
                        return Err(RoostReadError::ReceiveHalted);
                    }
                    // Fail closed on locked/halted/AwaitingKeys E2EE custody even when `sync_rooms`
                    // observed 0 new remote frames (so `open_with_protector` never ran). Unlocked
                    // `SealingHeld` / Guest readers stay allowed on reads.
                    match super::roost_access::resolve_e2ee_custody_state(
                        runtime.e2ee_engine().as_ref(),
                        ws,
                    )
                    .await
                    {
                        super::roost_access::CustodyVerdict::Terminal { reason, .. } => {
                            return Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Forbidden,
                                reason,
                            )));
                        }
                        super::roost_access::CustodyVerdict::Active(
                            crate::e2ee::E2eeStateV2::AwaitingKeys { .. },
                        ) => {
                            return Err(RoostReadError::Port(PortError::new(
                                PortErrorKind::Forbidden,
                                "e2ee_workspace_locked",
                            )));
                        }
                        super::roost_access::CustodyVerdict::Plaintext
                        | super::roost_access::CustodyVerdict::Active(_) => {}
                    }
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
    match Box::pin(pull_room_strict_bounded_raw(
        runtime,
        ns,
        ws,
        sid,
        room,
        timeout_ms,
        timeout_reason,
    ))
    .await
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
    if !rooms.is_empty()
        && let Err(err) = ns.sync_rooms(rooms, Some(DEFAULT_REMOTE_ID), true).await
    {
        lody_telemetry::tracing::debug!(
            workspace_id = %ws.0,
            %err,
            "best-effort machine flock pull failed"
        );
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

    let roost = ns.roost(session_roost_id(ws, sid));
    if let Err(err) = ensure_client_roost_index_caught_up(&roost, encrypted).await {
        return Err(map_roost_read_error(runtime, ws, err).await);
    }
    let suppressed = match load_suppressed_turn_ids(&roost).await {
        Ok(set) => set,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let mut effective_opts = roost_opts.clone();
    effective_opts
        .suppressed_turn_ids
        .extend(suppressed.iter().cloned());
    let empty_loaded = HashMap::new();

    if let Some(eid) = target_entry_id.map(str::trim).filter(|s| !s.is_empty()) {
        let biz_set = HashSet::from([eid.to_string()]);
        let resolved = match resolve_authoritative_primary_turn_ids(
            &roost,
            &biz_set,
            &empty_loaded,
            &effective_opts,
        )
        .await
        {
            Ok(r) => r,
            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
        };
        let Some(primary_tid) = resolved.authoritative.get(eid).cloned() else {
            return Ok(None);
        };
        let st_map =
            match read_state_turn_ids_for_primaries(&roost, std::slice::from_ref(&primary_tid))
                .await
            {
                Ok(m) => m,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
        let perm_map = match read_perm_turn_ids_for_assistants(&roost, &[eid.to_string()]).await {
            Ok(m) => m,
            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
        };
        let mut fetch_ids = vec![primary_tid.clone()];
        let mut seen_fetch = HashSet::from([primary_tid.clone()]);
        for st_id in st_map.get(&primary_tid).into_iter().flatten() {
            let lower = st_id.to_ascii_lowercase();
            if !effective_opts.suppressed_turn_ids.contains(&lower)
                && seen_fetch.insert(lower.clone())
            {
                fetch_ids.push(lower);
            }
        }
        for perm_id in perm_map.get(eid).into_iter().flatten() {
            let lower = perm_id.to_ascii_lowercase();
            if !effective_opts.suppressed_turn_ids.contains(&lower)
                && seen_fetch.insert(lower.clone())
            {
                fetch_ids.push(lower);
            }
        }
        let fetched = match fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await {
            Ok(m) => m,
            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
        };
        let mut turns: Vec<RawRoostTurn> = fetched.into_values().collect();
        turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
        effective_opts.authoritative_primary_by_business_id = Some(resolved.authoritative);
        return Ok(find_roost_permission_turn(
            &turns,
            Some(eid),
            target_item_id,
            request_id,
            &effective_opts,
        ));
    }

    let mut cursor: Option<String> = None;
    loop {
        let (page, used_limit) =
            match scan_turn_entries(&roost, true, INDEX_SCAN_PAGE_LIMIT, cursor.as_deref()).await {
                Ok(res) => res,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
        if page.is_empty() {
            break;
        }
        let next_cursor = page.last().map(|(tid, _)| tid.clone());

        let mut candidates: Vec<(String, Option<String>)> = Vec::new();
        let mut page_biz: HashSet<String> = HashSet::new();
        for (tid, info) in &page {
            if info.kind == McTurnKind::Primary
                && !info.superseded
                && !effective_opts.suppressed_turn_ids.contains(tid)
                && info.role.as_deref() != Some("user")
            {
                if let Some(ref biz) = info.business_id {
                    page_biz.insert(biz.clone());
                }
                candidates.push((tid.clone(), info.business_id.clone()));
            }
        }

        if !candidates.is_empty() {
            let resolved = match resolve_authoritative_primary_turn_ids(
                &roost,
                &page_biz,
                &empty_loaded,
                &effective_opts,
            )
            .await
            {
                Ok(r) => r,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
            let mut kept: Vec<(String, Option<String>)> = Vec::new();
            for (tid, biz_opt) in candidates {
                if resolved.superseded_turn_ids.contains(&tid) {
                    continue;
                }
                if let Some(ref biz) = biz_opt {
                    if resolved.eliminated_business_ids.contains(biz) {
                        continue;
                    }
                    if !resolved
                        .authoritative
                        .get(biz)
                        .is_some_and(|auth| auth.eq_ignore_ascii_case(&tid))
                    {
                        continue;
                    }
                }
                kept.push((tid, biz_opt));
            }

            if !kept.is_empty() {
                let kept_tids: Vec<String> = kept.iter().map(|(t, _)| t.clone()).collect();
                let kept_biz_ids: Vec<String> =
                    kept.iter().filter_map(|(_, b)| b.clone()).collect();
                let st_map = match read_state_turn_ids_for_primaries(&roost, &kept_tids).await {
                    Ok(m) => m,
                    Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                };
                let perm_map = match read_perm_turn_ids_for_assistants(&roost, &kept_biz_ids).await
                {
                    Ok(m) => m,
                    Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                };
                let mut fetch_ids = Vec::new();
                let mut seen_fetch = HashSet::new();
                for (tid, biz_opt) in &kept {
                    if seen_fetch.insert(tid.clone()) {
                        fetch_ids.push(tid.clone());
                    }
                    for st_id in st_map.get(tid).into_iter().flatten() {
                        let lower = st_id.to_ascii_lowercase();
                        if !effective_opts.suppressed_turn_ids.contains(&lower)
                            && seen_fetch.insert(lower.clone())
                        {
                            fetch_ids.push(lower);
                        }
                    }
                    if let Some(biz) = biz_opt {
                        for perm_id in perm_map.get(biz).into_iter().flatten() {
                            let lower = perm_id.to_ascii_lowercase();
                            if !effective_opts.suppressed_turn_ids.contains(&lower)
                                && seen_fetch.insert(lower.clone())
                            {
                                fetch_ids.push(lower);
                            }
                        }
                    }
                }
                let fetched =
                    match fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await {
                        Ok(m) => m,
                        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                    };

                for (tid, biz_opt) in kept {
                    let Some(primary_turn) = fetched.get(&tid).cloned() else {
                        continue;
                    };
                    let mut single_turns = vec![primary_turn];
                    for st_id in st_map.get(&tid).into_iter().flatten() {
                        let lower = st_id.to_ascii_lowercase();
                        if !effective_opts.suppressed_turn_ids.contains(&lower)
                            && let Some(turn) = fetched.get(&lower)
                        {
                            single_turns.push(turn.clone());
                        }
                    }
                    if let Some(ref biz) = biz_opt {
                        for perm_id in perm_map.get(biz).into_iter().flatten() {
                            let lower = perm_id.to_ascii_lowercase();
                            if !effective_opts.suppressed_turn_ids.contains(&lower)
                                && let Some(turn) = fetched.get(&lower)
                            {
                                single_turns.push(turn.clone());
                            }
                        }
                    }
                    single_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
                    let mut per_opts = effective_opts.clone();
                    per_opts.authoritative_primary_by_business_id =
                        biz_opt.map(|biz| HashMap::from([(biz, tid.clone())]));
                    if let Some(hit) = find_roost_permission_turn(
                        &single_turns,
                        None,
                        target_item_id,
                        request_id,
                        &per_opts,
                    ) {
                        return Ok(Some(hit));
                    }
                }
            }
        }

        if page.len() < used_limit || next_cursor.is_none() || next_cursor == cursor {
            break;
        }
        cursor = next_cursor;
    }

    Ok(None)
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
/// - Index-backed cross-page anti-hijack lookup (`REQ-E2EE-23`)
/// - `invalid_option` validation matching Loro
/// - Idempotency / conflict detection (including replayed local `CreateOnce` writes)
/// - Single-batch atomic `CreateOnce` + `SealOnce` with deterministic `key_b64`
/// - Fail-closed remote upload ACK (failing on `Terminal`/`WriteBlocked`/`OfflineOrTimeout`).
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
                None,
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
        let intent = trimmed_str(reply.get("e2eeIntent"))
            .ok_or_else(|| PortError::new(PortErrorKind::Forbidden, "e2ee_workspace_locked"))?;
        signed_outcome["e2eeIntent"] = json!(intent);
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

    if write_res.replayed {
        let missing = || PortError::new(PortErrorKind::Unavailable, "permission_reply_unverified");
        let existing_tid = write_res.turn_id_hex.as_deref().ok_or_else(missing)?;
        let recorded = read_recorded_permission_outcome(args.ns, args.ws, args.sid, existing_tid)
            .await
            .ok_or_else(missing)?;
        if !same_permission_outcome(&recorded, &outcome_val) {
            return Ok(RespondPermissionResultState::Conflict);
        }
    }

    let tracker = RoostPendingUploadTracker::begin(
        args.runtime,
        args.ns,
        args.ws,
        args.sid,
        args.session_coord,
        &write_res,
        "permission_response",
        args.request_id,
        now_epoch_ms(args.runtime),
        remote_configured,
    )
    .await?;
    finish_roost_permission_upload(
        args.runtime,
        args.ns,
        args.ws,
        args.sid,
        args.catalog_coord,
        args.session_coord,
        Some(tracker),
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
    tracker: Option<RoostPendingUploadTracker<'_>>,
) -> PortResult<RespondPermissionResultState> {
    let upload = confirm_decision_upload(runtime, ns, ws, sid, session_coord, tracker).await?;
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
            let mapped_reason = normalize_proposal_forbidden_reason(reason);
            Err(PortError::new(PortErrorKind::Forbidden, mapped_reason))
        }
        RoostUploadOutcome::OfflineOrTimeout { .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Err(PortError::new(PortErrorKind::Unavailable, "upload_failed"))
        }
    }
}

fn find_roost_notice_in_turns_with_offset(
    roost_turns: &[RawRoostTurn],
    entry_id: &str,
    item_id: &str,
    roost_opts: &RoostProjectionOptions,
    entry_index_offset: usize,
) -> Option<FoundRoostNotice> {
    let trimmed_eid = entry_id.trim();
    let (reconstructed, _) =
        reconstruct_roost_entries_detailed_with_options(roost_turns, roost_opts);
    for (local_i, projected) in reconstructed.iter().enumerate() {
        let i = entry_index_offset.saturating_add(local_i);
        let entry = &projected.entry;
        if !trimmed_eid.is_empty()
            && entry["id"] != trimmed_eid
            && format!("idx:{i}") != trimmed_eid
        {
            continue;
        }
        let Some(items) = entry.get("items").and_then(Value::as_array) else {
            continue;
        };
        let actual_entry_id = entry
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or(trimmed_eid);
        if let Some((j, item)) = items.iter().enumerate().find(|(j, item)| {
            let matches = item["itemId"] == item_id
                || item["id"] == item_id
                || [
                    format!("idx:{actual_entry_id}:{j}"),
                    format!("idx:{trimmed_eid}:{j}"),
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
                .unwrap_or_else(|| trimmed_eid.to_string());
            return Some(FoundRoostNotice {
                primary_turn_id: projected.primary_turn_id.clone(),
                latest_state_turn_id: projected.latest_state_turn_id.clone(),
                raw_latest_state_turn_id: projected.latest_state_turn_id.clone(),
                raw_used_segments: Vec::new(),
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
    find_roost_notice_in_turns_with_offset(roost_turns, entry_id, item_id, roost_opts, 0)
}

async fn map_proposal_read_error(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    err: RoostReadError,
) -> PortError {
    let mapped = map_roost_read_error(runtime, ws, err).await;
    if mapped.kind == PortErrorKind::Forbidden {
        PortError::new(
            PortErrorKind::Forbidden,
            normalize_proposal_forbidden_reason(mapped.message),
        )
    } else {
        mapped
    }
}

/// Locates a proposal `system_notice` in `{ws}:sh:{sid}` via the client Roost index (`REQ-E2EE-23`).
///
/// - `pull_fresh == true` (`decideProposal`): fail-closed strict pull so sibling proposal decisions
///   made on other devices are preserved and 403/503/timeout never mutate stale state.
/// - `pull_fresh == false` (`inspectProposal`): fail-closed on 403/E2EE, saves transient
///   `Unavailable` pull errors and propagates them only on a local miss.
/// - Projects `notice.entry` / `notice.meta` WITH `suppressed_turn_ids` while populating
///   un-suppressed `raw_latest_state_turn_id` and `raw_used_segments` (`REQ-WRITE-15`).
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
    let mut transient_pull_err: Option<PortError> = None;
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
    } else if !runtime.read_only_offline() && runtime.namespace_has_remote(ws) {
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

    let roost = ns.roost(session_roost_id(ws, sid));
    if let Err(err) = ensure_client_roost_index_caught_up(&roost, encrypted).await {
        return Err(map_proposal_read_error(runtime, ws, err).await);
    }
    let suppressed = match load_suppressed_turn_ids(&roost).await {
        Ok(set) => set,
        Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
    };

    let mut roost_opts = session_coord.roost_projection_options();
    roost_opts.encrypted = encrypted;
    if roost_opts.local_owner_hex.is_none()
        && let Ok((_, owner)) = load_roost_writer_identity(runtime).await
    {
        roost_opts.local_owner_hex = Some(owner.to_ascii_lowercase());
    }
    roost_opts
        .suppressed_turn_ids
        .extend(suppressed.iter().cloned());

    let trimmed_eid = entry_id.trim();
    let empty_loaded = HashMap::new();

    if !trimmed_eid.is_empty() && !trimmed_eid.starts_with("idx:") {
        let biz_set = HashSet::from([trimmed_eid.to_string()]);
        let resolved = match resolve_authoritative_primary_turn_ids(
            &roost,
            &biz_set,
            &empty_loaded,
            &roost_opts,
        )
        .await
        {
            Ok(r) => r,
            Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
        };
        if let Some(primary_tid) = resolved.authoritative.get(trimmed_eid).cloned() {
            let biz_map = match read_biz_entries_batch(&roost, &[trimmed_eid.to_string()]).await {
                Ok(m) => m,
                Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
            };
            let st_map =
                match read_state_turn_ids_for_primaries(&roost, std::slice::from_ref(&primary_tid))
                    .await
                {
                    Ok(m) => m,
                    Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
                };
            let raw_state_ids = st_map.get(&primary_tid).cloned().unwrap_or_default();
            let raw_latest_state_turn_id = raw_state_ids.last().cloned();
            let raw_used_segments = biz_map
                .get(trimmed_eid)
                .map(|b| b.used_segments.clone())
                .unwrap_or_default();

            let mut fetch_ids = vec![primary_tid.clone()];
            let mut seen_fetch = HashSet::from([primary_tid]);
            for st_id in &raw_state_ids {
                let lower = st_id.to_ascii_lowercase();
                if !roost_opts.suppressed_turn_ids.contains(&lower)
                    && seen_fetch.insert(lower.clone())
                {
                    fetch_ids.push(lower);
                }
            }
            let fetched =
                match fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await {
                    Ok(m) => m,
                    Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
                };
            let mut turns: Vec<RawRoostTurn> = fetched.into_values().collect();
            turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
            let mut proj_opts = roost_opts.clone();
            proj_opts.authoritative_primary_by_business_id = Some(resolved.authoritative);
            if let Some(mut hit) =
                find_roost_notice_in_turns(&turns, trimmed_eid, item_id, &proj_opts)
            {
                hit.raw_latest_state_turn_id = raw_latest_state_turn_id;
                hit.raw_used_segments = raw_used_segments;
                return Ok(Some(hit));
            }
        }
        return match transient_pull_err {
            Some(err) => Err(err),
            None => Ok(None),
        };
    }

    if let Some(idx_str) = trimmed_eid.strip_prefix("idx:") {
        let Some(target_pos) = idx_str.parse::<usize>().ok() else {
            return match transient_pull_err {
                Some(err) => Err(err),
                None => Ok(None),
            };
        };
        let mut cursor: Option<String> = None;
        let mut visible_pos = 0usize;
        loop {
            let (page, used_limit) =
                match scan_turn_entries(&roost, false, INDEX_SCAN_PAGE_LIMIT, cursor.as_deref())
                    .await
                {
                    Ok(res) => res,
                    Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
                };
            if page.is_empty() {
                break;
            }
            let next_cursor = page.last().map(|(tid, _)| tid.clone());

            let mut candidates: Vec<(String, Option<String>)> = Vec::new();
            let mut page_biz: HashSet<String> = HashSet::new();
            for (tid, info) in &page {
                if info.kind == McTurnKind::Primary
                    && !info.superseded
                    && !roost_opts.suppressed_turn_ids.contains(tid)
                {
                    if let Some(ref biz) = info.business_id {
                        page_biz.insert(biz.clone());
                    }
                    candidates.push((tid.clone(), info.business_id.clone()));
                }
            }
            if !candidates.is_empty() {
                let resolved = match resolve_authoritative_primary_turn_ids(
                    &roost,
                    &page_biz,
                    &empty_loaded,
                    &roost_opts,
                )
                .await
                {
                    Ok(r) => r,
                    Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
                };
                for (tid, biz_opt) in candidates {
                    if resolved.superseded_turn_ids.contains(&tid) {
                        continue;
                    }
                    if let Some(ref biz) = biz_opt {
                        if resolved.eliminated_business_ids.contains(biz) {
                            continue;
                        }
                        if !resolved
                            .authoritative
                            .get(biz)
                            .is_some_and(|auth| auth.eq_ignore_ascii_case(&tid))
                        {
                            continue;
                        }
                    }
                    if visible_pos == target_pos {
                        let st_map = match read_state_turn_ids_for_primaries(
                            &roost,
                            std::slice::from_ref(&tid),
                        )
                        .await
                        {
                            Ok(m) => m,
                            Err(err) => {
                                return Err(map_proposal_read_error(runtime, ws, err).await);
                            }
                        };
                        let raw_state_ids = st_map.get(&tid).cloned().unwrap_or_default();
                        let raw_latest_state_turn_id = raw_state_ids.last().cloned();
                        let raw_used_segments = if let Some(ref biz) = biz_opt {
                            let biz_map =
                                match read_biz_entries_batch(&roost, std::slice::from_ref(biz))
                                    .await
                                {
                                    Ok(m) => m,
                                    Err(err) => {
                                        return Err(map_proposal_read_error(runtime, ws, err).await);
                                    }
                                };
                            biz_map
                                .get(biz)
                                .map(|b| b.used_segments.clone())
                                .unwrap_or_default()
                        } else {
                            Vec::new()
                        };
                        let mut fetch_ids = vec![tid.clone()];
                        let mut seen_fetch = HashSet::from([tid.clone()]);
                        for st_id in &raw_state_ids {
                            let lower = st_id.to_ascii_lowercase();
                            if !roost_opts.suppressed_turn_ids.contains(&lower)
                                && seen_fetch.insert(lower.clone())
                            {
                                fetch_ids.push(lower);
                            }
                        }
                        let fetched =
                            match fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly)
                                .await
                            {
                                Ok(m) => m,
                                Err(err) => {
                                    return Err(map_proposal_read_error(runtime, ws, err).await);
                                }
                            };
                        let mut turns: Vec<RawRoostTurn> = fetched.into_values().collect();
                        turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
                        let mut per_opts = roost_opts.clone();
                        per_opts.authoritative_primary_by_business_id =
                            biz_opt.map(|biz| HashMap::from([(biz, tid.clone())]));
                        if let Some(mut hit) = find_roost_notice_in_turns_with_offset(
                            &turns,
                            trimmed_eid,
                            item_id,
                            &per_opts,
                            target_pos,
                        ) {
                            hit.raw_latest_state_turn_id = raw_latest_state_turn_id;
                            hit.raw_used_segments = raw_used_segments;
                            return Ok(Some(hit));
                        }
                        return match transient_pull_err {
                            Some(err) => Err(err),
                            None => Ok(None),
                        };
                    }
                    visible_pos = visible_pos.saturating_add(1);
                }
            }
            if page.len() < used_limit || next_cursor.is_none() || next_cursor == cursor {
                break;
            }
            cursor = next_cursor;
        }
        return match transient_pull_err {
            Some(err) => Err(err),
            None => Ok(None),
        };
    }

    // Empty `entry_id`: reverse scan `lody_mc_turn_v1` filtered by authoritative primary selection.
    let mut cursor: Option<String> = None;
    loop {
        let (page, used_limit) =
            match scan_turn_entries(&roost, true, INDEX_SCAN_PAGE_LIMIT, cursor.as_deref()).await {
                Ok(res) => res,
                Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
            };
        if page.is_empty() {
            break;
        }
        let next_cursor = page.last().map(|(tid, _)| tid.clone());

        let mut candidates: Vec<(String, Option<String>)> = Vec::new();
        let mut page_biz: HashSet<String> = HashSet::new();
        for (tid, info) in &page {
            if info.kind == McTurnKind::Primary
                && !info.superseded
                && !roost_opts.suppressed_turn_ids.contains(tid)
                && info.role.as_deref() != Some("user")
            {
                if let Some(ref biz) = info.business_id {
                    page_biz.insert(biz.clone());
                }
                candidates.push((tid.clone(), info.business_id.clone()));
            }
        }

        if !candidates.is_empty() {
            let resolved = match resolve_authoritative_primary_turn_ids(
                &roost,
                &page_biz,
                &empty_loaded,
                &roost_opts,
            )
            .await
            {
                Ok(r) => r,
                Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
            };
            let mut kept: Vec<(String, Option<String>)> = Vec::new();
            for (tid, biz_opt) in candidates {
                if resolved.superseded_turn_ids.contains(&tid) {
                    continue;
                }
                if let Some(ref biz) = biz_opt {
                    if resolved.eliminated_business_ids.contains(biz) {
                        continue;
                    }
                    if !resolved
                        .authoritative
                        .get(biz)
                        .is_some_and(|auth| auth.eq_ignore_ascii_case(&tid))
                    {
                        continue;
                    }
                }
                kept.push((tid, biz_opt));
            }
            if !kept.is_empty() {
                let kept_tids: Vec<String> = kept.iter().map(|(t, _)| t.clone()).collect();
                let kept_biz_ids: Vec<String> =
                    kept.iter().filter_map(|(_, b)| b.clone()).collect();
                let st_map = match read_state_turn_ids_for_primaries(&roost, &kept_tids).await {
                    Ok(m) => m,
                    Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
                };
                let biz_map = match read_biz_entries_batch(&roost, &kept_biz_ids).await {
                    Ok(m) => m,
                    Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
                };
                let mut fetch_ids = Vec::new();
                let mut seen_fetch = HashSet::new();
                for (tid, _) in &kept {
                    if seen_fetch.insert(tid.clone()) {
                        fetch_ids.push(tid.clone());
                    }
                    for st_id in st_map.get(tid).into_iter().flatten() {
                        let lower = st_id.to_ascii_lowercase();
                        if !roost_opts.suppressed_turn_ids.contains(&lower)
                            && seen_fetch.insert(lower.clone())
                        {
                            fetch_ids.push(lower);
                        }
                    }
                }
                let fetched =
                    match fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await {
                        Ok(m) => m,
                        Err(err) => return Err(map_proposal_read_error(runtime, ws, err).await),
                    };
                for (tid, biz_opt) in kept {
                    let Some(primary_turn) = fetched.get(&tid).cloned() else {
                        continue;
                    };
                    let raw_state_ids = st_map.get(&tid).cloned().unwrap_or_default();
                    let raw_latest_state_turn_id = raw_state_ids.last().cloned();
                    let raw_used_segments = biz_opt
                        .as_deref()
                        .and_then(|b| biz_map.get(b))
                        .map(|b| b.used_segments.clone())
                        .unwrap_or_default();
                    let mut single_turns = vec![primary_turn];
                    for st_id in &raw_state_ids {
                        let lower = st_id.to_ascii_lowercase();
                        if !roost_opts.suppressed_turn_ids.contains(&lower)
                            && let Some(turn) = fetched.get(&lower)
                        {
                            single_turns.push(turn.clone());
                        }
                    }
                    single_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
                    let mut per_opts = roost_opts.clone();
                    per_opts.authoritative_primary_by_business_id =
                        biz_opt.map(|biz| HashMap::from([(biz, tid.clone())]));
                    if let Some(mut hit) =
                        find_roost_notice_in_turns(&single_turns, "", item_id, &per_opts)
                    {
                        hit.raw_latest_state_turn_id = raw_latest_state_turn_id;
                        hit.raw_used_segments = raw_used_segments;
                        return Ok(Some(hit));
                    }
                }
            }
        }

        if page.len() < used_limit || next_cursor.is_none() || next_cursor == cursor {
            break;
        }
        cursor = next_cursor;
    }

    match transient_pull_err {
        Some(err) => Err(err),
        None => Ok(None),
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
    let (mut segment_id, mut envelope) = build_roost_notice_state_envelope(
        &notice.primary_turn_id,
        notice.latest_state_turn_id.as_deref(),
        &notice.business_id,
        &owner_hex,
        &notice.primary_entry,
        &next_entry,
        notice.item_index,
    )?;
    // The projected head excludes refused/offline decisions. A changed decision must
    // follow them in the outbox, while retrying the latest decision reuses its seal.
    if let Some(raw_head) = notice.raw_latest_state_turn_id.as_deref()
        && Some(raw_head) != notice.latest_state_turn_id.as_deref()
    {
        let roost = ns.roost(session_roost_id(ws, sid));
        let raw = fetch_roost_turns_batch(&roost, vec![raw_head.to_owned()], ReadMode::LocalOnly)
            .await
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "proposal_write_unknown"))?;
        let head = raw
            .get(raw_head)
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "proposal_write_unknown"))?;
        if head.owner_hex.eq_ignore_ascii_case(&owner_hex)
            && head.content.get("content") == envelope.get("content")
        {
            segment_id =
                trimmed_str(head.content["lodyHistory"].get("segmentId")).ok_or_else(|| {
                    PortError::new(PortErrorKind::Unavailable, "proposal_write_unknown")
                })?;
            envelope = head.content.clone();
        } else if notice.raw_used_segments.contains(&segment_id) {
            // Each changed decision needs a fresh CreateOnce key, even A → B → A.
            let prefix = format!("{segment_id}-");
            let next = notice
                .raw_used_segments
                .iter()
                .filter_map(|s| s.strip_prefix(&prefix)?.parse::<u64>().ok())
                .max()
                .unwrap_or_default()
                .checked_add(1)
                .ok_or_else(|| PortError::new(PortErrorKind::Conflict, "proposal_write_unknown"))?;
            segment_id = format!("{prefix}{next}");
            envelope["lodyHistory"]["segmentId"] = json!(segment_id);
        }
    }
    let key_b64 = roost_binding_key_b64("message", &notice.business_id, &segment_id);
    let sealed =
        atomic_write_and_seal_roost_turn(ns, ws, sid, &writer_seed_b64, &key_b64, &envelope)
            .await?;
    let tracker = RoostPendingUploadTracker::begin(
        runtime,
        ns,
        ws,
        sid,
        session_coord,
        &sealed,
        "notice_state",
        &notice.business_id,
        now_epoch_ms(runtime),
        session_coord.is_remote_configured(),
    )
    .await?;
    confirm_roost_notice_upload(runtime, ns, ws, sid, session_coord, Some(tracker)).await
}

pub(super) fn normalize_proposal_forbidden_reason(reason: String) -> String {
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
    tracker: Option<RoostPendingUploadTracker<'_>>,
) -> PortResult<()> {
    let upload = confirm_decision_upload(runtime, ns, ws, sid, session_coord, tracker).await?;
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

/// Looks up `input_id` in `{ws}:sh:{sid}` via the full-stream client Roost index (`REQ-E2EE-24`)
/// with optional bounded 5s remote pull, zero depth truncation, and cross-page anti-hijack.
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

    let local_owner_hex = match load_roost_writer_identity(runtime).await {
        Ok((_, owner)) => Some(owner.to_ascii_lowercase()),
        Err(_) => None,
    };

    let roost = ns.roost(session_roost_id(ws, sid));
    if let Err(err) = ensure_client_roost_index_caught_up(&roost, encrypted).await {
        return Err(map_roost_read_error(runtime, ws, err).await);
    }
    let suppressed = match load_suppressed_turn_ids(&roost).await {
        Ok(set) => set,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };

    let biz_map = match read_biz_entries_batch(&roost, &[input_id.to_string()]).await {
        Ok(m) => m,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let Some(biz_entry) = biz_map.get(input_id) else {
        if let Some(err) = pull_err {
            return Err(err);
        }
        return Ok(RoostUserTurnLookup::NotFound);
    };
    if biz_entry.primary_turn_ids.is_empty() {
        if let Some(err) = pull_err {
            return Err(err);
        }
        return Ok(RoostUserTurnLookup::NotFound);
    }

    let superseded_set: HashSet<String> = biz_entry
        .superseded_turn_ids
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let superseded_primary_ids: Vec<String> = biz_entry
        .primary_turn_ids
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .filter(|tid| superseded_set.contains(tid))
        .collect();
    let any_unsuperseded_primary = superseded_primary_ids.len() < biz_entry.primary_turn_ids.len();
    if !any_unsuperseded_primary {
        let turn_map = match read_turn_entries_batch(&roost, &superseded_primary_ids).await {
            Ok(m) => m,
            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
        };
        if turn_map
            .values()
            .any(|info| info.role.as_deref() == Some("user"))
        {
            return Ok(RoostUserTurnLookup::Superseded);
        }
        if let Some(err) = pull_err {
            return Err(err);
        }
        return Ok(RoostUserTurnLookup::NotFound);
    }

    // Resolve the authoritative user primary with EMPTY `suppressed_turn_ids` so locally-sealed
    // `lody_mc_supp_v1` `UnconfirmedUpload` user turns are NOT eliminated as false
    // `NotFound`/`Superseded` and instead classify as `PendingUpload`.
    let primary_resolve_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: local_owner_hex.clone(),
        suppressed_turn_ids: HashSet::new(),
        authoritative_primary_by_business_id: None,
    };
    let empty_loaded = HashMap::new();
    let biz_set = HashSet::from([input_id.to_string()]);
    let resolved = match resolve_authoritative_primary_turn_ids(
        &roost,
        &biz_set,
        &empty_loaded,
        &primary_resolve_opts,
    )
    .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let Some(primary_turn_id) = resolved.authoritative.get(input_id).cloned() else {
        if !superseded_primary_ids.is_empty() {
            let turn_map = match read_turn_entries_batch(&roost, &superseded_primary_ids).await {
                Ok(m) => m,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
            if turn_map
                .values()
                .any(|info| info.role.as_deref() == Some("user"))
            {
                return Ok(RoostUserTurnLookup::Superseded);
            }
        }
        if let Some(err) = pull_err {
            return Err(err);
        }
        return Ok(RoostUserTurnLookup::NotFound);
    };
    let is_unconfirmed_suppressed = suppressed.contains(&primary_turn_id);

    // Filter `suppressed` ONLY from `lody_mc_st_v1[primary_turn_id]` (not from the user primary).
    let st_map =
        match read_state_turn_ids_for_primaries(&roost, std::slice::from_ref(&primary_turn_id))
            .await
        {
            Ok(m) => m,
            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
        };
    let mut fetch_ids = vec![primary_turn_id.clone()];
    let mut seen_fetch = HashSet::from([primary_turn_id.clone()]);
    for st_id in st_map.get(&primary_turn_id).into_iter().flatten() {
        let lower = st_id.to_ascii_lowercase();
        if !suppressed.contains(&lower) && seen_fetch.insert(lower.clone()) {
            fetch_ids.push(lower);
        }
    }
    let fetched = match fetch_roost_turns_batch(&roost, fetch_ids, ReadMode::LocalOnly).await {
        Ok(m) => m,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let mut user_turns: Vec<RawRoostTurn> = fetched.into_values().collect();
    user_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));

    let user_proj_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: local_owner_hex.clone(),
        suppressed_turn_ids: HashSet::new(),
        authoritative_primary_by_business_id: Some(HashMap::from([(
            input_id.to_string(),
            primary_turn_id.clone(),
        )])),
    };
    let (projected_user, _) =
        reconstruct_roost_entries_detailed_with_options(&user_turns, &user_proj_opts);
    let Some(matched) = projected_user.into_iter().find(|p| {
        p.entry.get("role").and_then(Value::as_str) == Some("user")
            && p.entry.get("id").and_then(Value::as_str) == Some(input_id)
    }) else {
        if !superseded_primary_ids.is_empty() {
            let turn_map = match read_turn_entries_batch(&roost, &superseded_primary_ids).await {
                Ok(m) => m,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
            if turn_map
                .values()
                .any(|info| info.role.as_deref() == Some("user"))
            {
                return Ok(RoostUserTurnLookup::Superseded);
            }
        }
        if let Some(err) = pull_err {
            return Err(err);
        }
        return Ok(RoostUserTurnLookup::NotFound);
    };
    let primary_owner_hex = matched.primary_owner_hex;
    let entry = matched.entry;

    // Anti-hijack assistant reply lookup via `lody_mc_reply_v1[sha256(input_id)]`:
    // exclude suppressed/superseded turns and verify the reply is authoritative for its own `businessId`.
    let mut has_assistant_reply = false;
    let reply_map = match read_reply_turn_ids_for_users(&roost, &[input_id.to_string()]).await {
        Ok(m) => m,
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    let candidate_reply_ids: Vec<String> = reply_map
        .get(input_id)
        .into_iter()
        .flatten()
        .map(|s| s.to_ascii_lowercase())
        .filter(|tid| !suppressed.contains(tid))
        .collect();
    if !candidate_reply_ids.is_empty() {
        let reply_entries = match read_turn_entries_batch(&roost, &candidate_reply_ids).await {
            Ok(m) => m,
            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
        };
        let mut reply_candidates: Vec<(String, Option<String>)> = Vec::new();
        let mut reply_biz_set: HashSet<String> = HashSet::new();
        for tid in candidate_reply_ids {
            if let Some(info) = reply_entries.get(&tid)
                && info.kind == McTurnKind::Primary
                && !info.superseded
                && info.role.as_deref() == Some("assistant")
                && info.user_turn_id.as_deref() == Some(input_id)
            {
                if let Some(ref biz) = info.business_id {
                    reply_biz_set.insert(biz.clone());
                }
                reply_candidates.push((tid, info.business_id.clone()));
            }
        }
        if !reply_candidates.is_empty() {
            let reply_opts = RoostProjectionOptions {
                encrypted,
                local_owner_hex: local_owner_hex.clone(),
                suppressed_turn_ids: suppressed.clone(),
                authoritative_primary_by_business_id: None,
            };
            let reply_resolved = match resolve_authoritative_primary_turn_ids(
                &roost,
                &reply_biz_set,
                &empty_loaded,
                &reply_opts,
            )
            .await
            {
                Ok(r) => r,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
            let mut live_reply_ids: Vec<String> = Vec::new();
            for (tid, biz_opt) in reply_candidates {
                if reply_resolved.superseded_turn_ids.contains(&tid) {
                    continue;
                }
                if let Some(ref biz) = biz_opt {
                    if reply_resolved.eliminated_business_ids.contains(biz) {
                        continue;
                    }
                    if !reply_resolved
                        .authoritative
                        .get(biz)
                        .is_some_and(|auth| auth.eq_ignore_ascii_case(&tid))
                    {
                        continue;
                    }
                }
                live_reply_ids.push(tid);
            }
            if !live_reply_ids.is_empty() {
                let fetched_replies = match fetch_roost_turns_batch(
                    &roost,
                    live_reply_ids,
                    ReadMode::LocalOnly,
                )
                .await
                {
                    Ok(m) => m,
                    Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                };
                let mut reply_turns: Vec<RawRoostTurn> = fetched_replies.into_values().collect();
                reply_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
                let mut verify_reply_opts = reply_opts;
                verify_reply_opts.authoritative_primary_by_business_id =
                    Some(reply_resolved.authoritative);
                let (projected_replies, _) = reconstruct_roost_entries_detailed_with_options(
                    &reply_turns,
                    &verify_reply_opts,
                );
                has_assistant_reply = projected_replies.iter().any(|p| {
                    p.entry.get("role").and_then(Value::as_str) == Some("assistant")
                        && p.entry.get("userTurnId").and_then(Value::as_str) == Some(input_id)
                });
            }
        }
    }

    let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
    let authored_locally = local_owner_hex.as_deref() == Some(primary_owner_hex.as_str());
    let server_already_acknowledged = has_assistant_reply
        || matches!(
            status,
            "handled"
                | "failed"
                | "canceled"
                | "cancelled"
                | "processing"
                | "seen"
                | "delivery_unknown"
        );

    if !server_already_acknowledged
        && (is_unconfirmed_suppressed
            || (remote_configured
                && authored_locally
                && (pull_err.is_some()
                    || roost_stream_has_pending_outbox_or_block(ns, ws, sid).await)))
    {
        return Ok(RoostUserTurnLookup::PendingUpload {
            entry,
            primary_turn_id,
        });
    }

    if pull_err.is_some()
        && !has_assistant_reply
        && !matches!(status, "handled" | "failed" | "canceled" | "cancelled")
    {
        return Ok(RoostUserTurnLookup::UnverifiedPullFailed);
    }
    Ok(RoostUserTurnLookup::Confirmed {
        entry,
        primary_turn_id,
        has_assistant_reply,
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
    let roost = ns.roost(session_roost_id(ws, sid));
    let has_suppressed = match load_suppressed_turn_ids(&roost).await {
        Ok(set) => !set.is_empty(),
        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
    };
    if !has_suppressed && !roost_stream_has_pending_outbox_or_block(ns, ws, sid).await {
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

    let (_, fresh_meta) = load_session_meta_fields_cas(runtime, ws, sid).await?;
    if fresh_meta.get("isArchived").and_then(Value::as_bool) == Some(true) {
        return Err(PortError::new(PortErrorKind::Conflict, "session_not_ready"));
    }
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
        let upload = confirm_room_upload_bounded(
            runtime,
            ns,
            ws,
            sid,
            &[RoomKey::doc(session_doc_id(sid)), RoomKey::meta()],
            remote_configured,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
        )
        .await;
        match upload {
            RoostUploadOutcome::Confirmed => {
                session_coord.clear_uncertain_input(sid, input_id);
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(RetryPendingInputState::Queued);
            }
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                drop(session_coord.refresh_session(sid, false, true).await);
                return Err(PortError::new(PortErrorKind::Forbidden, reason));
            }
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(RetryPendingInputState::Pending);
            }
        }
    }

    let mut final_meta = fresh_meta;
    // Re-check Roost once when online to close any concurrent daemon `mq -> :sh:` promotion race.
    if remote_configured {
        let second =
            lookup_roost_user_turn(runtime, ns, ws, sid, input_id, true, true, encrypted).await?;
        (_, final_meta) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        if meta_marks_missing_history(&final_meta, input_id) {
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
            &final_meta,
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

    if let Some(state) = classify_missing_retry_input_from_meta(&final_meta, input_id) {
        if state != RetryPendingInputState::Pending {
            session_coord.clear_uncertain_input(sid, input_id);
        }
        session_coord.flush_session_now(sid);
        return Ok(state);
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
    let (entry, primary_turn_id, has_assistant_reply) = match lookup {
        RoostUserTurnLookup::NotFound => return Ok(None),
        RoostUserTurnLookup::UnverifiedPullFailed => {
            return Ok(Some(RetryPendingInputState::Pending));
        }
        RoostUserTurnLookup::Superseded => {
            session_coord.clear_uncertain_input(sid, input_id);
            session_coord.flush_session_now(sid);
            return Ok(Some(RetryPendingInputState::Terminal));
        }
        RoostUserTurnLookup::PendingUpload {
            entry,
            primary_turn_id,
        } => {
            let now_ms = now_epoch_ms(runtime);
            let marker = AtomicRoostWriteResult {
                turn_id_hex: Some(primary_turn_id.clone()),
                sealed_hash: None,
                replayed: true,
            };
            let tracker_kind =
                if entry.get("status").and_then(Value::as_str) == Some("pending_apply") {
                    "guide_turn"
                } else {
                    "user_turn"
                };
            let upload_tracker = RoostPendingUploadTracker::begin(
                runtime,
                ns,
                ws,
                sid,
                session_coord,
                &marker,
                tracker_kind,
                input_id,
                now_ms,
                remote_configured,
            )
            .await?;
            let target_rooms = session_roost_and_doc_rooms(ws, sid);
            let upload = confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                &target_rooms,
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await;
            upload_tracker.finish(runtime, ws, &upload).await?;
            match upload {
                RoostUploadOutcome::Confirmed => {
                    // Re-read locally (0 network) so any daemon state patch, reply, or supersession
                    // pulled by `confirm_room_upload_bounded` is observed before classifying.
                    match lookup_roost_user_turn(
                        runtime, ns, ws, sid, input_id, false, false, encrypted,
                    )
                    .await?
                    {
                        RoostUserTurnLookup::Superseded => {
                            session_coord.clear_uncertain_input(sid, input_id);
                            session_coord.flush_session_now(sid);
                            return Ok(Some(RetryPendingInputState::Terminal));
                        }
                        RoostUserTurnLookup::Confirmed {
                            entry: fresh_entry,
                            primary_turn_id: fresh_tid,
                            has_assistant_reply: fresh_reply,
                        } => (fresh_entry, fresh_tid, fresh_reply),
                        _ => (entry, primary_turn_id, false),
                    }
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
        } => {
            let roost = ns.roost(session_roost_id(ws, sid));
            let clear_set = HashSet::from([primary_turn_id.to_ascii_lowercase()]);
            if let Err(err) = clear_room_unconfirmed_uploads_matching(&roost, &clear_set, || {
                session_coord.in_flight_uploads_for(sid)
            })
            .await
            {
                return Err(map_roost_read_error(runtime, ws, err).await);
            }
            (entry, primary_turn_id, has_assistant_reply)
        }
    };

    let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
    let is_applied_steer = entry
        .pointer("/inputConfig/_lodyDeliveryKind")
        .and_then(Value::as_str)
        == Some("steer");
    let steer_meta_status = meta_steer_turn_status(meta_fields, input_id);
    if meta_fields_retire_retry_input(meta_fields, input_id)
        || matches!(status, "handled" | "failed" | "canceled" | "cancelled")
        || has_assistant_reply
    {
        session_coord.clear_uncertain_input(sid, input_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Some(RetryPendingInputState::Settled));
    }
    if status == "processing"
        || is_applied_steer
        || steer_meta_status == Some("processing")
        || trimmed_str(meta_fields.get("processingUserMsgId")).as_deref() == Some(input_id)
        || (status == "pending_apply" && steer_meta_status == Some("pending"))
    {
        session_coord.clear_uncertain_input(sid, input_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Some(RetryPendingInputState::Accepted));
    }
    if steer_meta_status == Some("delivery_unknown") || !matches!(status, "pending" | "seen") {
        // Keep `uncertain_input` intact for unacknowledged `pending_apply` and `delivery_unknown`
        // steers; NEVER overwrite `:meta.latestUserMsgId` or falsely report `Accepted`.
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(Some(RetryPendingInputState::Pending));
    }

    let now_ms = now_epoch_ms(runtime);
    let mut local_owner_hex = session_coord.roost_projection_options().local_owner_hex;
    if local_owner_hex.is_none()
        && let Ok((_, owner)) = load_roost_writer_identity(runtime).await
    {
        local_owner_hex = Some(owner.to_ascii_lowercase());
    }
    publish_roost_latest_user_msg_cas(
        runtime,
        ws,
        ns,
        sid,
        input_id,
        Some(&primary_turn_id),
        now_ms,
        remote_configured,
        encrypted,
        local_owner_hex.as_deref(),
    )
    .await?;
    let meta_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[RoomKey::meta()],
        remote_configured,
        ROOST_RECOVERY_PULL_TIMEOUT_MS,
    )
    .await;
    match meta_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Err(PortError::new(PortErrorKind::Forbidden, reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(Some(RetryPendingInputState::Pending));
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

    session_coord.clear_uncertain_input(sid, input_id);
    drop(session_coord.refresh_session(sid, false, true).await);
    Ok(Some(RetryPendingInputState::Accepted))
}

#[cfg(test)]
#[path = "roost_ops_tests.rs"]
mod tests;
