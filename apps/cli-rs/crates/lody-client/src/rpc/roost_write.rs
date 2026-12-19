//! Centralized atomic Roost stream write helpers (`lodyHistory` v1).
//!
//! Enforces Invariants 1, 2, 3, and 7 across all Roost client write paths:
//! - Deterministic `key_b64 = base64(json!([kind, business_id, segment_id]))`
//! - Single-batch atomic `CreateOnce` + `SealOnce { expected_next_seq: 1 }` with
//!   `lody_client_once_receipts` / `lody_client_once_turns` idempotency receipts so
//!   retries never fail with `Stale` and crashes never leave unsealed orphan turns
//! - Causal `parents` chained from the newest locally sealed turn when present
//! - Fail-closed remote upload confirmation (`confirm_room_upload_bounded`) aligned with
//!   Electron `native-roost-client.ts`, with 3-way `blocked_rooms` classification and one-shot
//!   5s E2EE key catchup
//! - Monotonic `:meta.latestUserMsgId` / `lastUserActivityAt` CAS (`publish_roost_latest_user_msg_cas`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_mobile_projection::{
    ManageMessageQueueResult, ManageMessageQueueResultState, RawRoostTurn, RoostProjectionOptions,
    SendTurnResult, mq_item_matches_id, mq_item_turn_id, reconstruct_roost_entries_with_options,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    RepoError, RoomKey, RoomKind, RoostBatchWrite, RoostErrorKind, RoostIndexEntry, RoostIndexKey,
    RoostIndexPut, RoostParentRef, RoostQuery, WireValue,
};
use loro_repo_client::{
    ClientError, DocHandle, Namespace, ReadMode, RoostHandle, RoostWriteBatchOpts,
};
use serde_json::{Map, Value, json};

use super::roost_ops::{
    ROOST_RECOVERY_PULL_TIMEOUT_MS, map_roost_read_error, pull_room_strict_bounded,
};
pub(crate) use super::roost_steer_write::send_roost_guide_turn;
use super::roost_steer_write::{
    clear_roost_burned_primary, peek_roost_burned_primary, retire_burned_primary_supersession,
};
pub(crate) use super::roost_upload_confirm::*;
use super::steer::{build_human_author, history_items_from_input_config, push_map_entry_set_op};
use super::turns::{history_entry_in_flight, sign_member_turn};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    derive_owner_hex_from_seed, load_session_meta_fields_cas, now_iso, read_session_doc_root,
    require_user_id, trimmed_str, wire_value_from_json,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::e2ee_runtime::{ROOST_WRITER_SEED, turn_execution_content};
use crate::error::map_client_err;
use crate::rooms::{json_from_wire_value, session_doc_id, session_roost_id};
use crate::roost_index_client::{
    BurnedPrimaryRecord, McTurnKind, UnconfirmedUploadRecord, clear_room_unconfirmed_uploads,
    ensure_client_roost_index_caught_up, load_suppressed_turn_ids, mark_burned_primary,
    read_turn_entries_batch, resolve_authoritative_primary_turn_ids, scan_turn_entries,
    upsert_unconfirmed_upload,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_roost::fetch_roost_turns_batch;
use crate::util::random_uuid_v4;

/// Bounded wait budget for confirming Roost upload to Loro Streams on direct send.
pub(crate) const ROOST_UPLOAD_ACK_TIMEOUT_MS: u64 = 15_000;

const CLIENT_ONCE_RECEIPTS_TABLE: &str = "lody_client_once_receipts";
const CLIENT_ONCE_TURNS_TABLE: &str = "lody_client_once_turns";
const SEALED_RECEIPT_MARKER: &[u8] = b"sealed:v1";

/// Canonical deterministic Roost `CreateOnce` / `SealOnce` idempotency key matching
/// `engine/src/session_loro/roost.rs:lody_message_binding_key_b64`.
pub(crate) fn roost_binding_key_b64(kind: &str, business_id: &str, segment_id: &str) -> String {
    let key_json = json!([kind, business_id, segment_id]).to_string();
    STANDARD.encode(key_json.as_bytes())
}

/// Canonical `lodyHistory` v1 message envelope (`primary` or `state:*`).
pub(crate) fn build_lody_message_envelope(
    business_id: &str,
    segment_id: &str,
    content: &Value,
) -> Value {
    json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": business_id,
            "segmentId": segment_id,
        },
        "content": content,
        "attachments": [],
    })
}

/// Loads this installation's Ed25519 Roost writer seed and derives its lowercase 64-hex public key.
pub(crate) async fn load_roost_writer_identity(
    runtime: &LodyClientRuntime,
) -> PortResult<(String, String)> {
    let reply = runtime
        .e2ee_engine()
        .execute_s5_rpc(ROOST_WRITER_SEED, json!({}))
        .await?;
    let seed_b64 = trimmed_str(reply.get("seedB64"))
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "roost_writer_seed_unavailable"))?;
    let owner_hex = derive_owner_hex_from_seed(&seed_b64)?;
    Ok((seed_b64, owner_hex))
}

/// Normalizes `inputConfig` for a client-authored Roost `primary` user turn so that
/// `prompt`, `cliType`, and `agentType` are populated consistently BEFORE `e2eeIntent`
/// signing, while stripping any client-side synthetic steer markers (`_lodyDeliveryKind`,
/// `_lodySteerTarget`, `_lodySteerMode`) and nested `e2eeIntent`.
///
/// The daemon (not the client) sets `_lodyDeliveryKind = "steer"` in a `state:` patch ONLY
/// after `session/steer` succeeds; pre-setting it on a `pending_apply` primary entry would
/// cause daemon fallback admission (`admission.rs:125`) to drop non-applied steers and
/// `roost_steer.rs:698` to misclassify them as already applied.
pub(crate) fn normalize_roost_input_config(
    input_config: &Value,
    fallback_prompt: &str,
    meta_fields: &BTreeMap<String, Value>,
) -> Value {
    let mut normalized = input_config.as_object().cloned().unwrap_or_default();
    if !normalized.contains_key("prompt") {
        normalized.insert("prompt".to_string(), json!(fallback_prompt));
    }
    for key in ["cliType", "agentType"] {
        if !normalized.contains_key(key)
            && let Some(val) = trimmed_str(meta_fields.get(key))
        {
            normalized.insert(key.to_string(), Value::String(val));
        }
    }
    normalized.remove("e2eeIntent");
    normalized.remove("_lodyDeliveryKind");
    normalized.remove("_lodySteerTarget");
    normalized.remove("_lodySteerMode");
    Value::Object(normalized)
}

/// Returns `true` ONLY when `existing_intent` is non-empty and the canonical signed digest
/// (`turn_execution_content`) of `raw_input_config` matches `normalized_input_config`.
pub(crate) fn can_reuse_roost_e2ee_intent(
    raw_input_config: &Value,
    normalized_input_config: &Value,
    existing_intent: Option<&str>,
) -> bool {
    let Some(_) = existing_intent.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    matches!(
        (
            turn_execution_content(raw_input_config),
            turn_execution_content(normalized_input_config),
        ),
        (Ok(raw_canon), Ok(norm_canon)) if raw_canon == norm_canon
    )
}

/// Resolves an `e2eeIntent` bound to `normalized_input_config` on encrypted workspaces.
///
/// Reuses `existing_intent` ONLY when the canonical signed digest (`turn_execution_content`)
/// of `raw_input_config` matches `normalized_input_config`; otherwise re-signs so daemon
/// verification never fails due to backfilled `prompt` / `cliType` / `agentType`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve_roost_e2ee_intent(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
    sid: &SessionId,
    turn_id: &str,
    raw_input_config: &Value,
    normalized_input_config: &Value,
    existing_intent: Option<String>,
) -> PortResult<Option<String>> {
    match runtime.e2ee_engine().workspace_security_mode(ws) {
        WorkspaceSecurityMode::Plaintext => return Ok(None),
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            ));
        }
        WorkspaceSecurityMode::Encrypted { .. } => {}
    }
    if can_reuse_roost_e2ee_intent(
        raw_input_config,
        normalized_input_config,
        existing_intent.as_deref(),
    ) && let Some(existing) = existing_intent
    {
        return Ok(Some(existing));
    }
    let signed = sign_member_turn(
        runtime,
        ws,
        machine_id,
        sid,
        turn_id,
        normalized_input_config,
    )
    .await?;
    if signed.is_none() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_workspace_locked",
        ));
    }
    Ok(signed)
}

/// Unified caller-authorship takeover assessment for promoting or steering a queued `mq` item.
///
/// Member A's `userId`/`author`/`userName`/`e2eeIntent` are preserved ONLY when an unpaused,
/// unburned, non-`derivedFrom` item already carries a matching `humanInputReceipts[id].userId`
/// and does not require re-signing `e2eeIntent`. Otherwise, the active caller takes full
/// authorship (`user_id = caller`, `existing_intent = None`, stale `author`/`userName`/
/// `derivedFrom` cleared, receipt attributed to caller) so cross-member receipt forgery and
/// signer/author divergence are impossible.
pub(crate) struct MqAuthorshipPlan {
    pub is_paused: bool,
    pub has_derived_from: bool,
    pub item_user_id: Option<String>,
    pub takes_caller_authorship: bool,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn evaluate_mq_caller_authorship(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    root_val: &Value,
    item: &Value,
    base_id: &str,
    has_burned_primary: bool,
    raw_input_config: &Value,
    normalized_input_config: &Value,
) -> PortResult<MqAuthorshipPlan> {
    let encrypted = match runtime.e2ee_engine().workspace_security_mode(ws) {
        WorkspaceSecurityMode::Plaintext => false,
        WorkspaceSecurityMode::Encrypted { .. } => true,
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            ));
        }
    };
    let is_paused = item.get("paused").and_then(Value::as_bool) == Some(true);
    let has_derived_from = item.get("derivedFrom").is_some_and(|v| !v.is_null());
    let item_user_id = trimmed_str(item.get("userId"));
    let existing_item_receipt_matches = item_user_id.as_deref().is_some_and(|uid| {
        root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(base_id))
            .and_then(|r| r.get("userId"))
            .and_then(Value::as_str)
            .map(str::trim)
            == Some(uid)
    });
    let item_intent = trimmed_str(item.get("e2eeIntent"));
    let will_resign = encrypted
        && (is_paused
            || has_burned_primary
            || has_derived_from
            || !can_reuse_roost_e2ee_intent(
                raw_input_config,
                normalized_input_config,
                item_intent.as_deref(),
            ));
    let takes_caller_authorship = is_paused
        || has_burned_primary
        || has_derived_from
        || item_user_id.is_none()
        || !existing_item_receipt_matches
        || will_resign;
    Ok(MqAuthorshipPlan {
        is_paused,
        has_derived_from,
        item_user_id,
        takes_caller_authorship,
    })
}

/// Resolved turn identity and authorship when promoting or steering an `mq` entry into Roost.
///
/// Handles P0-3 (paused items after Stop reuse a permanently canceled Operation Inbox ID, so they
/// MUST mint `queue-resend:{original_turn_id}`, attribute to the resending user with a fresh
/// timestamp, and force fresh `e2eeIntent` signing) and unified caller-authorship takeover across
/// paused, burned, `derivedFrom`, unreceipted, missing-`userId`, and re-signed items.
pub(crate) struct PromotedMqIdentity {
    pub turn_id: String,
    pub user_id: String,
    pub timestamp: String,
    pub existing_intent: Option<String>,
    pub author: Option<Value>,
    pub user_name: Option<String>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve_promoted_mq_turn_identity(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    root_val: &Value,
    item: &Value,
    fallback_id: &str,
    has_burned_primary: bool,
    raw_input_config: &Value,
    normalized_input_config: &Value,
    now_ms: u64,
) -> PortResult<PromotedMqIdentity> {
    let base_id = mq_item_turn_id(item).unwrap_or(fallback_id);
    let plan = evaluate_mq_caller_authorship(
        runtime,
        ws,
        root_val,
        item,
        base_id,
        has_burned_primary,
        raw_input_config,
        normalized_input_config,
    )?;

    let turn_id = if has_burned_primary {
        random_uuid_v4()?
    } else if plan.is_paused {
        // An earlier resend can itself have been paused by a later Stop (`INV-8`).
        // Always derive a fresh `queue-resend:` turn ID so Operation Inbox cancellation
        // tombstones never silently drop a double-paused resend.
        format!("queue-resend:{base_id}")
    } else {
        base_id.to_string()
    };

    if plan.takes_caller_authorship {
        let user_id = require_user_id(runtime, None).await?;
        let timestamp = if plan.is_paused || has_burned_primary {
            now_iso(now_ms)
        } else {
            trimmed_str(item.get("timestamp")).unwrap_or_else(|| now_iso(now_ms))
        };
        Ok(PromotedMqIdentity {
            turn_id,
            user_id,
            timestamp,
            existing_intent: None,
            author: None,
            user_name: None,
        })
    } else {
        let user_id = match plan.item_user_id {
            Some(id) => id,
            None => require_user_id(runtime, None).await?,
        };
        let timestamp = trimmed_str(item.get("timestamp")).unwrap_or_else(|| now_iso(now_ms));
        Ok(PromotedMqIdentity {
            turn_id,
            user_id,
            timestamp,
            existing_intent: trimmed_str(item.get("e2eeIntent")),
            author: item.get("author").cloned(),
            user_name: item
                .get("userName")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
        })
    }
}

/// Hydrates the newest visible Roost turns when a session has not yet been opened/synced
/// in `session_coord` (cold session send/control path). Runs a bounded strict remote pull
/// when online with a configured remote (`REQ-CONS-06`) so HTTP 503/timeout/403/`ReceiveHalted`
/// fail closed instead of silently reading empty local SQLite via `ReadMode::PullOnce`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn hydrate_roost_turns_if_cold(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    is_roost: bool,
    tracked_synced: bool,
    tracked_roost: Vec<RawRoostTurn>,
    roost_opts: &mut RoostProjectionOptions,
) -> Result<Vec<RawRoostTurn>, crate::session_sync_roost::RoostReadError> {
    if is_roost && !tracked_synced {
        super::roost_access::sync_roost_before_index_read(
            super::roost_access::roost_read_sync(runtime, ws),
            ns,
            ws,
            sid,
        )
        .await?;
        let empty_set = HashSet::new();
        let page = crate::session_sync_roost::read_visible_roost_page(
            ns,
            ws,
            sid,
            None,
            8,
            ReadMode::LocalOnly,
            roost_opts.encrypted,
            roost_opts.local_owner_hex.clone(),
            &empty_set,
            &empty_set,
        )
        .await?;
        roost_opts.suppressed_turn_ids = page.suppressed_turn_ids;
        roost_opts.authoritative_primary_by_business_id =
            (!page.authoritative_primary_by_business_id.is_empty())
                .then_some(page.authoritative_primary_by_business_id);
        Ok(page.turns)
    } else {
        Ok(tracked_roost)
    }
}

/// Input fields for constructing a canonical Roost user or steer `HistoryEntry`.
pub(crate) struct RoostUserEntryInput<'a> {
    pub turn_id: &'a str,
    pub user_id: &'a str,
    pub timestamp: &'a str,
    pub input_config: &'a Value,
    pub fallback_prompt: &'a str,
    pub author: Option<&'a Value>,
    pub user_name: Option<&'a str>,
    pub e2ee_intent: Option<&'a str>,
    pub derived_from: Option<&'a Value>,
    pub background_task_id: Option<&'a str>,
    pub is_steer: bool,
    pub meta_fields: &'a BTreeMap<String, Value>,
}

/// Builds a canonical `HistoryEntry` for a Roost user turn or steer turn.
///
/// - Normal user turn: `status: "pending"`.
/// - Steer turn (`is_steer == true`): `status: "pending_apply"` with clean `inputConfig`
///   (matching `apps/cli/src/commands/session.ts:1837-1850`; UI steer badges project from
///   `:s:<sid>` `lodySteerLinks[turn_id] = { targetId, mode: "native" }`, and the daemon
///   stamps `inputConfig._lodyDeliveryKind = "steer"` in a `state:` patch once applied).
/// - E2EE intent sits at top-level `entry.e2eeIntent`, never inside `inputConfig`.
pub(crate) fn build_roost_user_entry(input: RoostUserEntryInput<'_>) -> Value {
    let normalized =
        normalize_roost_input_config(input.input_config, input.fallback_prompt, input.meta_fields);
    let input_config = normalized.as_object().cloned().unwrap_or_default();

    let items = history_items_from_input_config(&input_config, input.fallback_prompt);
    let resolved_author = input
        .author
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| build_human_author(input.user_id, input.user_name));

    let mut entry = Map::new();
    entry.insert("id".to_string(), json!(input.turn_id));
    entry.insert("role".to_string(), json!("user"));
    entry.insert(
        "status".to_string(),
        json!(if input.is_steer {
            "pending_apply"
        } else {
            "pending"
        }),
    );
    entry.insert("timestamp".to_string(), json!(input.timestamp));
    entry.insert("userId".to_string(), json!(input.user_id));
    entry.insert("author".to_string(), resolved_author);
    entry.insert("items".to_string(), Value::Array(items));
    entry.insert("inputConfig".to_string(), Value::Object(input_config));
    entry.insert("read".to_string(), json!(false));
    entry.insert("fileDiff".to_string(), json!([]));
    entry.insert("finished".to_string(), json!(true));
    if let Some(intent) = input.e2ee_intent.map(str::trim).filter(|s| !s.is_empty()) {
        entry.insert("e2eeIntent".to_string(), json!(intent));
    }
    if let Some(derived) = input.derived_from.filter(|v| v.is_object()) {
        entry.insert("derivedFrom".to_string(), derived.clone());
    }
    if let Some(task_id) = input
        .background_task_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        entry.insert("backgroundTaskId".to_string(), json!(task_id));
    }
    Value::Object(entry)
}

/// CAS-persists `humanInputReceipts[turn_id]` (and `lodySteerLinks[turn_id]` when steering)
/// in the `:s:<sid>` Loro session control document WITHOUT touching Loro `history` or `mq`.
pub(crate) async fn persist_roost_control_receipt(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    doc: &DocHandle,
    turn_id: &str,
    user_id: &str,
    steer_target_id: Option<&str>,
) -> PortResult<Value> {
    let steer_target = steer_target_id.map(str::trim).filter(|s| !s.is_empty());
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, ReadMode::LocalOnly).await?;
        let has_matching_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .and_then(|r| r.get("userId"))
            .and_then(Value::as_str)
            .map(str::trim)
            == Some(user_id.trim());
        let has_link = steer_target.is_none()
            || root_val
                .get("lodySteerLinks")
                .and_then(|m| m.get(turn_id))
                .is_some();

        let mut ops = Vec::new();
        if !has_matching_receipt {
            push_map_entry_set_op(
                &mut ops,
                &root_val,
                "humanInputReceipts",
                turn_id,
                json!({ "userId": user_id }),
            );
        }
        if let Some(target_id) = steer_target
            && !has_link
        {
            push_map_entry_set_op(
                &mut ops,
                &root_val,
                "lodySteerLinks",
                turn_id,
                json!({ "targetId": target_id, "mode": "native" }),
            );
        }
        if ops.is_empty() {
            return Ok(root_val);
        }
        if let Some(block_reason) =
            super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
        {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, ReadMode::LocalOnly).await?;
            return Ok(fresh);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "roost control receipt conflicted after CAS retries",
    ))
}

/// CAS-removes a queued item matching `item_id` from `:s:<sid>` `mq`, atomically clearing
/// `meta.queuePaused = false` whenever `unpause_queue` is `true` OR no remaining `mq` item
/// (other than the removed one) has `paused == true` (matching Loro `steer.rs`).
pub(crate) async fn remove_mq_item_doc_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    doc: &DocHandle,
    mode: ReadMode,
    item_id: &str,
    unpause_queue: bool,
) -> PortResult<Value> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let mut ops = Vec::new();
        let mut remaining_has_paused = false;
        if let Some(mq) = root_val.get("mq").and_then(Value::as_array) {
            let removed_idx = mq
                .iter()
                .enumerate()
                .find_map(|(i, item)| mq_item_matches_id(item, i, item_id).then_some(i));
            if let Some(idx) = removed_idx {
                ops.push(json!({
                    "op": "arr_splice",
                    "path": ["mq"],
                    "at": idx,
                    "del": 1,
                    "items": [],
                }));
            }
            remaining_has_paused = mq.iter().enumerate().any(|(i, item)| {
                Some(i) != removed_idx && item.get("paused").and_then(Value::as_bool) == Some(true)
            });
        }
        if (unpause_queue || !remaining_has_paused)
            && root_val
                .get("meta")
                .and_then(|m| m.get("queuePaused"))
                .and_then(Value::as_bool)
                == Some(true)
        {
            ops.push(json!({
                "op": "set",
                "path": ["meta", "queuePaused"],
                "value": false,
            }));
        }
        if ops.is_empty() {
            return Ok(root_val);
        }
        if let Some(block_reason) =
            super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
        {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok(fresh);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "mq item removal conflicted after CAS retries",
    ))
}

pub(crate) fn is_hex_bytes(s: &str, expected_bytes: usize) -> bool {
    s.len() == expected_bytes * 2 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// RAII guard ensuring a physical Roost turn marked in-flight in `session_coord` is always
/// unmarked on exit or cancellation (`REQ-GATE-10`).
pub(crate) struct InFlightUploadGuard<'a> {
    session_coord: &'a WorkspaceSessionCoordinator,
    sid: &'a SessionId,
    physical_turn_id: Option<String>,
}

impl<'a> InFlightUploadGuard<'a> {
    pub(crate) fn new(
        session_coord: &'a WorkspaceSessionCoordinator,
        sid: &'a SessionId,
        physical_turn_id: Option<&str>,
    ) -> Self {
        let tid = physical_turn_id.map(str::to_ascii_lowercase);
        if let Some(ref t) = tid {
            session_coord.mark_roost_upload_in_flight(sid, t);
        }
        Self {
            session_coord,
            sid,
            physical_turn_id: tid,
        }
    }

    pub(crate) fn finish(mut self) {
        if let Some(tid) = self.physical_turn_id.take() {
            self.session_coord
                .unmark_roost_upload_in_flight(self.sid, &tid);
        }
    }
}

impl Drop for InFlightUploadGuard<'_> {
    fn drop(&mut self) {
        if let Some(tid) = self.physical_turn_id.take() {
            self.session_coord
                .unmark_roost_upload_in_flight(self.sid, &tid);
        }
    }
}

/// Persists (or updates) an `UnconfirmedUpload` suppression record in `lody_mc_supp_v1`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_roost_unconfirmed_upload(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    physical_turn_id: Option<&str>,
    kind: &str,
    business_id: &str,
    now_ms: u64,
    last_error_403: bool,
) -> PortResult<()> {
    let Some(tid) = physical_turn_id.filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let roost = ns.roost(session_roost_id(ws, sid));
    let record = UnconfirmedUploadRecord {
        physical_turn_id: tid.to_ascii_lowercase(),
        kind: Some(kind.to_string()),
        business_id: Some(business_id.to_string()),
        item_index: None,
        request_id: None,
        outcome_hash: None,
        last_error_403,
        created_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
    };
    match upsert_unconfirmed_upload(&roost, &record).await {
        Ok(()) => Ok(()),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Clears all non-in-flight `UnconfirmedUpload` suppression records for this session's Roost room.
pub(crate) async fn clear_roost_unconfirmed_uploads(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
) -> PortResult<()> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let in_flight = session_coord.in_flight_uploads_for(sid);
    match clear_room_unconfirmed_uploads(&roost, &in_flight).await {
        Ok(_) => Ok(()),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Records a burned `CreateOnce` primary in `lody_mc_supp_v1` keyed by the stable `mq` item ID
/// (`REQ-WRITE-07`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_roost_burned_primary(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    stable_mq_key: &str,
    write_res: &AtomicRoostWriteResult,
    now_ms: u64,
) -> PortResult<()> {
    let (Some(physical_turn_id), Some(sealed_hash)) = (
        write_res.turn_id_hex.as_deref(),
        write_res.sealed_hash.as_deref(),
    ) else {
        return Ok(());
    };
    let roost = ns.roost(session_roost_id(ws, sid));
    let record = BurnedPrimaryRecord {
        logical_turn_id: stable_mq_key.to_string(),
        physical_turn_id: physical_turn_id.to_ascii_lowercase(),
        sealed_hash: sealed_hash.to_ascii_lowercase(),
        burned_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
    };
    match mark_burned_primary(&roost, &record).await {
        Ok(()) => Ok(()),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Reads the newest locally sealed, body-verified Roost turn to chain causal `parents`
/// (mirroring `direct-writes.ts:204,245` `latestSealedTurn()`).
pub(crate) async fn latest_sealed_parent(roost: &RoostHandle) -> Vec<RoostParentRef> {
    let Ok(wire) = roost
        .read(
            RoostQuery::Headers {
                before: None,
                after: None,
                limit: 16,
            },
            ReadMode::LocalOnly,
        )
        .await
    else {
        return Vec::new();
    };
    let Ok(json_val) = json_from_wire_value(WireValue(wire)) else {
        return Vec::new();
    };
    let root = json_val.get("data").unwrap_or(&json_val);
    let Some(headers) = root.get("headers").and_then(Value::as_array) else {
        return Vec::new();
    };
    for item in headers {
        let hdr = item.get("header").unwrap_or(item);
        let sealed = hdr.get("sealed").and_then(Value::as_bool).unwrap_or(false);
        let body_verified = hdr
            .get("body_verified")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let hash_verified = hdr
            .get("hash_verified")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !sealed || !body_verified || !hash_verified {
            continue;
        }
        if let (Some(id), Some(hash_hex)) = (
            hdr.get("turn_id")
                .and_then(Value::as_str)
                .filter(|s| is_hex_bytes(s, 16)),
            hdr.get("sealed_hash")
                .and_then(Value::as_str)
                .filter(|s| is_hex_bytes(s, 32)),
        ) {
            return vec![RoostParentRef {
                id: id.to_ascii_lowercase(),
                hash_hex: hash_hex.to_ascii_lowercase(),
            }];
        }
    }
    Vec::new()
}

/// Outcome of an atomic `CreateOnce` + `SealOnce` Roost turn write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AtomicRoostWriteResult {
    pub turn_id_hex: Option<String>,
    pub sealed_hash: Option<String>,
    pub replayed: bool,
}

async fn read_recorded_once_turn_id(
    roost: &RoostHandle,
    key_b64: &str,
) -> PortResult<Option<String>> {
    let wire = match roost
        .read(
            RoostQuery::IndexRead {
                keys: vec![RoostIndexKey {
                    table: CLIENT_ONCE_TURNS_TABLE.to_string(),
                    key_b64: key_b64.to_string(),
                }],
            },
            ReadMode::LocalOnly,
        )
        .await
    {
        Ok(wire) => wire,
        Err(err @ ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
            return Err(map_client_err(err));
        }
        Err(_) => return Ok(None),
    };
    let Ok(json_val) = json_from_wire_value(WireValue(wire)) else {
        return Ok(None);
    };
    let root = json_val.get("data").unwrap_or(&json_val);
    let Some(first) = root
        .get("values_b64")
        .or_else(|| root.get("values"))
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
    else {
        return Ok(None);
    };
    let Some(val_b64) = first
        .as_str()
        .or_else(|| first.get("value_b64").and_then(Value::as_str))
    else {
        return Ok(None);
    };
    let Ok(bytes) = STANDARD.decode(val_b64) else {
        return Ok(None);
    };
    Ok((bytes.len() == 16).then(|| hex::encode(bytes)))
}

async fn read_roost_turn_sealed_hash(
    roost: &RoostHandle,
    turn_id_hex: &str,
) -> PortResult<Option<String>> {
    let wire = match roost
        .read(
            RoostQuery::Header {
                turn_id: turn_id_hex.to_ascii_lowercase(),
            },
            ReadMode::LocalOnly,
        )
        .await
    {
        Ok(wire) => wire,
        Err(err @ ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
            return Err(map_client_err(err));
        }
        Err(_) => return Ok(None),
    };
    let Ok(json_val) = json_from_wire_value(WireValue(wire)) else {
        return Ok(None);
    };
    let root = json_val.get("data").unwrap_or(&json_val);
    let hdr = root.get("header").unwrap_or(root);
    let hash = hdr
        .get("sealed_hash")
        .and_then(Value::as_str)
        .filter(|h| is_hex_bytes(h, 32))
        .map(str::to_ascii_lowercase);
    Ok(hash)
}

/// Atomically creates and seals one Roost turn in a single `write_batch` transaction
/// (`CreateOnce` + `SealOnce { expected_next_seq: 1 }`) with explicit causal `parents` and
/// idempotency receipts so crashes never leave orphan turns and retries are idempotent no-ops.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn atomic_write_and_seal_roost_turn_with_parents(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    key_b64: &str,
    envelope: &Value,
    parents: Vec<RoostParentRef>,
) -> PortResult<AtomicRoostWriteResult> {
    let content_json = serde_json::to_string(envelope).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("encode roost envelope: {err}"),
        )
    })?;
    let roost = ns.roost(session_roost_id(ws, sid));
    let marker_b64 = STANDARD.encode(SEALED_RECEIPT_MARKER);

    let writes = vec![
        RoostBatchWrite::CreateOnce {
            key_b64: key_b64.to_string(),
            parents,
            content_json,
        },
        RoostBatchWrite::SealOnce {
            key_b64: key_b64.to_string(),
            expected_next_seq: 1,
        },
    ];
    let opts = RoostWriteBatchOpts {
        writer_seed_b64: writer_seed_b64.to_string(),
        index_puts: vec![
            RoostIndexPut {
                table: CLIENT_ONCE_RECEIPTS_TABLE.to_string(),
                key_b64: key_b64.to_string(),
                value_b64: marker_b64.clone(),
                once_key_b64: None,
                emit_event: false,
            },
            RoostIndexPut {
                table: CLIENT_ONCE_TURNS_TABLE.to_string(),
                key_b64: key_b64.to_string(),
                value_b64: String::new(),
                once_key_b64: Some(key_b64.to_string()),
                emit_event: false,
            },
        ],
        receipt_checks: vec![RoostIndexEntry {
            table: CLIENT_ONCE_RECEIPTS_TABLE.to_string(),
            key_b64: key_b64.to_string(),
            value_b64: Some(marker_b64),
        }],
        ..RoostWriteBatchOpts::default()
    };

    match roost.write_batch(writes, opts).await {
        Ok(res) => {
            if let Some(first) = res.updates.first() {
                let tid = first.turn_id_hex.to_ascii_lowercase();
                let sealed_hash = read_roost_turn_sealed_hash(&roost, &tid).await?;
                Ok(AtomicRoostWriteResult {
                    turn_id_hex: Some(tid),
                    sealed_hash,
                    replayed: false,
                })
            } else {
                let recorded = read_recorded_once_turn_id(&roost, key_b64).await?;
                let sealed_hash = match recorded.as_deref() {
                    Some(tid) => read_roost_turn_sealed_hash(&roost, tid).await?,
                    None => None,
                };
                Ok(AtomicRoostWriteResult {
                    turn_id_hex: recorded,
                    sealed_hash,
                    replayed: true,
                })
            }
        }
        Err(ClientError::Rpc(RepoError::RoostError {
            kind: RoostErrorKind::Stale,
            ..
        })) => {
            // The same `(owner, key_b64)` turn was already created and sealed previously without
            // a client receipt index entry (e.g. written prior to receipt indexing).
            Ok(AtomicRoostWriteResult {
                turn_id_hex: None,
                sealed_hash: None,
                replayed: true,
            })
        }
        Err(err) => Err(map_client_err(err)),
    }
}

/// Atomically creates and seals one Roost turn in a single `write_batch` transaction
/// chaining causal `parents` from the newest locally sealed turn when present.
pub(crate) async fn atomic_write_and_seal_roost_turn(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    key_b64: &str,
    envelope: &Value,
) -> PortResult<AtomicRoostWriteResult> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let parents = latest_sealed_parent(&roost).await;
    atomic_write_and_seal_roost_turn_with_parents(
        ns,
        ws,
        sid,
        writer_seed_b64,
        key_b64,
        envelope,
        parents,
    )
    .await
}

/// Returns the pair of session rooms `[roost_room, doc_room]` for a Roost-backed session.
pub(crate) fn session_roost_and_doc_rooms(ws: &WorkspaceId, sid: &SessionId) -> [RoomKey; 2] {
    [
        RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid)),
        RoomKey::doc(session_doc_id(sid)),
    ]
}

/// Monotonically publishes `:meta.latestUserMsgId` (and monotonic `messageQueueUpdatedAt` /
/// `lastUserActivityAt`) inside a CAS retry loop (`REQ-WRITE-20`).
///
/// Inside each CAS iteration, inspects the latest `:meta.latestUserMsgId` against the Roost
/// client index (performing at most one bounded strict Roost pull if `cur_latest` is missing
/// locally) so a concurrent newer turn `u2` is NEVER regressed back to an older `u1`.
/// Returns `Ok(true)` when `latestUserMsgId` was set to `turn_id`, `Ok(false)` when preserved,
/// or `Err(Conflict("session_meta_latest_user_msg_cas_conflict"))` when 8 CAS retries exhaust.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn publish_roost_latest_user_msg_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    turn_id: &str,
    target_primary_turn_id: Option<&str>,
    now_ms: u64,
    remote_configured: bool,
    encrypted: bool,
    local_owner_hex: Option<&str>,
) -> PortResult<bool> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let doc_id = session_doc_id(sid);
    let owner_lower = local_owner_hex
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let empty_loaded = HashMap::new();

    let target_primary_lower = match target_primary_turn_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(tid) => Some(tid.to_ascii_lowercase()),
        None => {
            if let Err(err) = ensure_client_roost_index_caught_up(&roost, encrypted).await {
                return Err(map_roost_read_error(runtime, ws, err).await);
            }
            let target_opts = RoostProjectionOptions {
                encrypted,
                local_owner_hex: owner_lower.clone(),
                suppressed_turn_ids: HashSet::new(),
                authoritative_primary_by_business_id: None,
            };
            let target_set = HashSet::from([turn_id.to_string()]);
            let resolved = match resolve_authoritative_primary_turn_ids(
                &roost,
                &target_set,
                &empty_loaded,
                &target_opts,
            )
            .await
            {
                Ok(r) => r,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
            resolved.authoritative.get(turn_id).cloned()
        }
    };

    let mut pulled_roost_once = false;
    let mut pulled_for_biz: Option<String> = None;
    let mut pull_failed = false;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = now_ms.max(prev_updated.saturating_add(1));
        let cur_activity = fields
            .get("lastUserActivityAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_activity = cur_activity.max(now_ms);

        let cur_latest = trimmed_str(fields.get("latestUserMsgId"));
        let should_set_latest = match cur_latest {
            None => true,
            Some(ref id) if id == turn_id => false,
            Some(other_biz) => {
                if let Err(err) = ensure_client_roost_index_caught_up(&roost, encrypted).await {
                    return Err(map_roost_read_error(runtime, ws, err).await);
                }
                let suppressed = match load_suppressed_turn_ids(&roost).await {
                    Ok(set) => set,
                    Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                };
                let mut roost_opts = RoostProjectionOptions {
                    encrypted,
                    local_owner_hex: owner_lower.clone(),
                    suppressed_turn_ids: suppressed,
                    authoritative_primary_by_business_id: None,
                };
                let other_set = HashSet::from([other_biz.clone()]);
                let mut resolved = match resolve_authoritative_primary_turn_ids(
                    &roost,
                    &other_set,
                    &empty_loaded,
                    &roost_opts,
                )
                .await
                {
                    Ok(r) => r,
                    Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                };

                let missing_locally = !resolved.authoritative.contains_key(&other_biz)
                    && !resolved.eliminated_business_ids.contains(&other_biz);
                let mut unverified_missing = false;
                let cloud_synced = remote_configured || runtime.remote_streams_configured();
                if missing_locally && cloud_synced {
                    if runtime.read_only_offline() {
                        unverified_missing = true;
                    } else if !remote_configured {
                        if super::roost_access::require_attached_remote_if_cloud_online(runtime, ws)
                            .is_err()
                        {
                            pull_failed = true;
                            unverified_missing = true;
                        }
                    } else if !pulled_roost_once {
                        pulled_roost_once = true;
                        pulled_for_biz = Some(other_biz.clone());
                        let roost_room =
                            RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
                        match pull_room_strict_bounded(
                            runtime,
                            ns,
                            ws,
                            sid,
                            roost_room,
                            encrypted,
                            ROOST_RECOVERY_PULL_TIMEOUT_MS,
                            "roost_meta_cas_pull_timeout",
                        )
                        .await
                        {
                            Ok(()) => {
                                if let Err(err) =
                                    ensure_client_roost_index_caught_up(&roost, encrypted).await
                                {
                                    return Err(map_roost_read_error(runtime, ws, err).await);
                                }
                                roost_opts.suppressed_turn_ids =
                                    match load_suppressed_turn_ids(&roost).await {
                                        Ok(set) => set,
                                        Err(err) => {
                                            return Err(
                                                map_roost_read_error(runtime, ws, err).await
                                            );
                                        }
                                    };
                                resolved = match resolve_authoritative_primary_turn_ids(
                                    &roost,
                                    &other_set,
                                    &empty_loaded,
                                    &roost_opts,
                                )
                                .await
                                {
                                    Ok(r) => r,
                                    Err(err) => {
                                        return Err(map_roost_read_error(runtime, ws, err).await);
                                    }
                                };
                            }
                            Err(err) if err.kind == PortErrorKind::Forbidden => return Err(err),
                            Err(_) => {
                                pull_failed = true;
                                unverified_missing = true;
                            }
                        }
                    } else if pull_failed || pulled_for_biz.as_deref() != Some(other_biz.as_str()) {
                        unverified_missing = true;
                    }
                }

                if let Some(cur_tid) = resolved.authoritative.get(&other_biz) {
                    let turn_entries = match read_turn_entries_batch(
                        &roost,
                        std::slice::from_ref(cur_tid),
                    )
                    .await
                    {
                        Ok(map) => map,
                        Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                    };
                    let is_user = if let Some(info) = turn_entries.get(cur_tid) {
                        info.role.as_deref() == Some("user")
                    } else {
                        let fetched = match fetch_roost_turns_batch(
                            &roost,
                            vec![cur_tid.clone()],
                            ReadMode::LocalOnly,
                        )
                        .await
                        {
                            Ok(map) => map,
                            Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                        };
                        fetched.get(cur_tid).is_some_and(|t| {
                            t.content
                                .get("content")
                                .and_then(|c| c.get("role"))
                                .or_else(|| t.content.get("role"))
                                .and_then(Value::as_str)
                                == Some("user")
                        })
                    };
                    match target_primary_lower.as_deref() {
                        Some(target_lower) => !(is_user && cur_tid.as_str() > target_lower),
                        None => !is_user && cur_activity <= now_ms,
                    }
                } else if resolved.eliminated_business_ids.contains(&other_biz) {
                    true
                } else {
                    !unverified_missing && cur_activity <= now_ms
                }
            }
        };

        let mut ops = vec![
            set_doc_meta_field(
                &doc_id,
                "messageQueueUpdatedAt",
                wire_value_from_json(&json!(next_updated))?,
            ),
            set_doc_meta_field(
                &doc_id,
                "lastUserActivityAt",
                wire_value_from_json(&json!(next_activity))?,
            ),
        ];
        if should_set_latest {
            ops.push(set_doc_meta_field(
                &doc_id,
                "latestUserMsgId",
                wire_value_from_json(&Value::String(turn_id.to_string()))?,
            ));
        }
        if let Some(block_reason) =
            super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
        {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(should_set_latest);
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "session_meta_latest_user_msg_cas_conflict",
    ))
}

/// Returns `true` when a user turn `status` indicates the turn has already reached the daemon
/// or terminated (`handled`, `failed`, `canceled`, `cancelled`, `completed`, `done`, `error`,
/// `processing`, or `seen`).
pub(crate) fn user_turn_status_settled_or_in_progress(status: &str) -> bool {
    matches!(
        status,
        "handled"
            | "failed"
            | "canceled"
            | "cancelled"
            | "completed"
            | "done"
            | "error"
            | "processing"
            | "seen"
    )
}

/// Returns `true` when `:meta` explicitly marks exact `turn_id` as settled, canceled, applied,
/// preserved, or retired for missing history. Never uses unordered `latestUserMsgId != turn_id`.
pub(crate) fn meta_turn_settled_exact(
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
) -> bool {
    if trimmed_str(meta_fields.get("lastHandledUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(meta_fields.get("settledActivationUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(meta_fields.get("lastCanceledTurn")).as_deref() == Some(turn_id)
        || super::roost_ops::meta_marks_missing_history(meta_fields, turn_id)
    {
        return true;
    }
    if meta_fields
        .get("steerTurnStatuses")
        .and_then(|m| m.get(turn_id))
        .and_then(|v| trimmed_str(Some(v)))
        .is_some_and(|st| user_turn_status_settled_or_in_progress(&st))
    {
        return true;
    }
    let op_id = format!("steer:{turn_id}");
    meta_fields
        .get("steerOperationLedger")
        .and_then(|ledger| ledger.get(&op_id))
        .is_some_and(|entry| {
            trimmed_str(entry.get("delivery")).as_deref() == Some("applied")
                || trimmed_str(entry.get("cancellationPolicy")).as_deref() == Some("preserve")
        })
}

/// Returns `true` when `:meta` records `delivery_unknown` / `delivery == "unknown"` for exact
/// `turn_id`, requiring fail-closed `Unknown("steer_outcome_unknown")` on duplicate-ID replay.
pub(crate) fn meta_turn_delivery_unknown(
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
) -> bool {
    if meta_fields
        .get("steerTurnStatuses")
        .and_then(|m| m.get(turn_id))
        .and_then(|v| trimmed_str(Some(v)))
        .as_deref()
        == Some("delivery_unknown")
    {
        return true;
    }
    let op_id = format!("steer:{turn_id}");
    meta_fields
        .get("steerOperationLedger")
        .and_then(|ledger| ledger.get(&op_id))
        .and_then(|entry| trimmed_str(entry.get("delivery")))
        .as_deref()
        == Some("unknown")
}

/// Pre-send duplicate-ID classification for Roost `sendTurn` (`INV-6` symmetry with Loro).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RoostSendExistingTurn {
    /// Absent from Roost history (and not settled in `:meta`) — proceed normally.
    Proceed,
    /// Already present & settled/superseded in Roost history (or settled in `:meta`) —
    /// short-circuit with zero Roost/`mq`/`lody_mc_supp_v1`/`:meta` writes and zero
    /// `session/dispatch-turn`, returning `Accepted { id, rpc_accepted: Some(false) }`.
    AlreadySettledOrSuperseded,
    /// Already present in Roost history with `status == "delivery_unknown"` — fail closed with
    /// zero writes and zero RPCs, returning `Unknown { id, reason: Some("steer_outcome_unknown") }`.
    AlreadyDeliveryUnknown,
    /// Already confirmed in Roost history as an active non-superseded primary — never seal
    /// a duplicate primary or suppress it in `lody_mc_supp_v1`, and never append it to `mq`.
    AlreadyConfirmedActive {
        primary_turn_id: String,
        is_pending_apply: bool,
    },
    /// Already sealed locally in `{ws}:sh:{sid}` with an unconfirmed pending upload — never
    /// fall through to `should_queue_roost_send_turn` / `:s:<sid>.mq` append.
    AlreadyPendingUploadActive {
        primary_turn_id: String,
        is_pending_apply: bool,
    },
}

async fn roost_turn_followed_by_later_entry(
    roost: &RoostHandle,
    primary_turn_id: &str,
    turn_id: &str,
    suppressed: &HashSet<String>,
) -> Result<bool, crate::session_sync_roost::RoostReadError> {
    let mut cursor = primary_turn_id.to_ascii_lowercase();
    loop {
        let (page, used_limit) = scan_turn_entries(roost, false, 64, Some(&cursor)).await?;
        let page_len = page.len();
        let mut last_tid = None;
        for (tid, info) in page {
            last_tid = Some(tid.clone());
            if info.superseded || suppressed.contains(&tid) || info.kind != McTurnKind::Primary {
                continue;
            }
            let role = info.role.as_deref();
            if role == Some("assistant")
                || (role == Some("user") && info.business_id.as_deref() != Some(turn_id))
            {
                return Ok(true);
            }
        }
        if page_len < used_limit {
            return Ok(false);
        }
        let Some(next) = last_tid else {
            return Ok(false);
        };
        cursor = next;
    }
}

/// Inspects the caught-up Roost client index + `:meta` settlement pointers BEFORE direct/queued
/// branching so replayed `sendTurn(id = ...)` matches Loro `INV-6` semantics.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn inspect_roost_existing_user_turn_for_send(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    turn_id: &str,
    meta_fields: &BTreeMap<String, Value>,
    remote_configured: bool,
    encrypted: bool,
) -> PortResult<RoostSendExistingTurn> {
    let meta_settled = meta_turn_settled_exact(meta_fields, turn_id);
    let meta_delivery_unknown = meta_turn_delivery_unknown(meta_fields, turn_id);

    let lookup = super::roost_ops::lookup_roost_user_turn(
        runtime,
        ns,
        ws,
        sid,
        turn_id,
        remote_configured,
        false,
        encrypted,
    )
    .await?;

    match lookup {
        super::roost_ops::RoostUserTurnLookup::NotFound => {
            if meta_settled {
                Ok(RoostSendExistingTurn::AlreadySettledOrSuperseded)
            } else if meta_delivery_unknown {
                Ok(RoostSendExistingTurn::AlreadyDeliveryUnknown)
            } else {
                Ok(RoostSendExistingTurn::Proceed)
            }
        }
        super::roost_ops::RoostUserTurnLookup::PendingUpload {
            entry,
            primary_turn_id,
        } => {
            let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
            if meta_settled || user_turn_status_settled_or_in_progress(status) {
                Ok(RoostSendExistingTurn::AlreadySettledOrSuperseded)
            } else if meta_delivery_unknown || status == "delivery_unknown" {
                Ok(RoostSendExistingTurn::AlreadyDeliveryUnknown)
            } else {
                Ok(RoostSendExistingTurn::AlreadyPendingUploadActive {
                    primary_turn_id,
                    is_pending_apply: status == "pending_apply",
                })
            }
        }
        super::roost_ops::RoostUserTurnLookup::Superseded => {
            Ok(RoostSendExistingTurn::AlreadySettledOrSuperseded)
        }
        super::roost_ops::RoostUserTurnLookup::Confirmed {
            entry,
            primary_turn_id,
            has_assistant_reply,
        } => {
            let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
            if user_turn_status_settled_or_in_progress(status)
                || has_assistant_reply
                || meta_settled
            {
                return Ok(RoostSendExistingTurn::AlreadySettledOrSuperseded);
            }
            if meta_delivery_unknown || status == "delivery_unknown" {
                return Ok(RoostSendExistingTurn::AlreadyDeliveryUnknown);
            }
            if status == "pending_apply" {
                return Ok(RoostSendExistingTurn::AlreadyConfirmedActive {
                    primary_turn_id,
                    is_pending_apply: true,
                });
            }
            let roost = ns.roost(session_roost_id(ws, sid));
            let suppressed = match load_suppressed_turn_ids(&roost).await {
                Ok(set) => set,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
            let followed = match roost_turn_followed_by_later_entry(
                &roost,
                &primary_turn_id,
                turn_id,
                &suppressed,
            )
            .await
            {
                Ok(v) => v,
                Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
            };
            if followed {
                return Ok(RoostSendExistingTurn::AlreadySettledOrSuperseded);
            }
            Ok(RoostSendExistingTurn::AlreadyConfirmedActive {
                primary_turn_id,
                is_pending_apply: false,
            })
        }
    }
}

/// Parameters for direct Roost `sendTurn` (normal or `guide=true` steer) orchestration.
pub(crate) struct RoostSendTurnContext<'a> {
    pub runtime: &'a LodyClientRuntime,
    pub ws: &'a WorkspaceId,
    pub ns: &'a Namespace,
    pub sid: &'a SessionId,
    pub doc: &'a DocHandle,
    pub catalog_coord: &'a Arc<WorkspaceCatalogCoordinator>,
    pub session_coord: &'a Arc<WorkspaceSessionCoordinator>,
    pub meta_fields: &'a BTreeMap<String, Value>,
    pub target_machine_id: &'a str,
    pub turn_id: String,
    pub user_id: &'a str,
    pub now_ms: u64,
    pub iso: &'a str,
    pub composed_text: &'a str,
    pub input_config: &'a Value,
    pub e2ee_intent: Option<&'a str>,
    pub background_task_id: Option<&'a str>,
    pub existing_confirmed_primary: Option<String>,
}

pub(crate) fn meta_indicates_roost_session_busy(
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
) -> bool {
    let status_type = meta_fields
        .get("status")
        .and_then(|s| s.get("type"))
        .and_then(Value::as_str);
    if matches!(
        status_type,
        Some(
            "working"
                | "running"
                | "pending"
                | "processing"
                | "streaming"
                | "initializing"
                | "requestPermission"
        )
    ) {
        return true;
    }
    if let Some(processing) = trimmed_str(meta_fields.get("processingUserMsgId"))
        && processing != turn_id
        && trimmed_str(meta_fields.get("lastHandledUserMsgId")).as_deref()
            != Some(processing.as_str())
    {
        return true;
    }
    let Some(latest) = trimmed_str(meta_fields.get("latestUserMsgId")) else {
        return false;
    };
    if latest == turn_id {
        return false;
    }
    let handled = trimmed_str(meta_fields.get("lastHandledUserMsgId")).as_deref()
        == Some(latest.as_str())
        || trimmed_str(meta_fields.get("settledActivationUserMsgId")).as_deref()
            == Some(latest.as_str())
        || trimmed_str(meta_fields.get("lastCanceledTurn")).as_deref() == Some(latest.as_str())
        || trimmed_str(meta_fields.get("lastMissingHistoryUserMsgId")).as_deref()
            == Some(latest.as_str())
        || meta_fields
            .get("missingHistoryUserMsgIds")
            .and_then(|m| m.get(&latest))
            .and_then(Value::as_bool)
            == Some(true);
    !handled
}

/// Returns `true` when a non-guide Roost `sendTurn` must queue behind existing work in `:s:<sid>` `mq`.
pub(crate) async fn should_queue_roost_send_turn(
    doc: &DocHandle,
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
    explicit_queue: bool,
    effective_roost: &[RawRoostTurn],
    roost_opts: &RoostProjectionOptions,
) -> PortResult<bool> {
    if explicit_queue {
        return Ok(true);
    }
    if meta_indicates_roost_session_busy(meta_fields, turn_id) {
        return Ok(true);
    }
    let (_, current_doc) = read_session_doc_root(doc, ReadMode::LocalOnly).await?;
    let mq_items = current_doc
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if mq_items
        .iter()
        .enumerate()
        .any(|(i, item)| mq_item_matches_id(item, i, turn_id))
    {
        return Ok(true);
    }
    let queue_had_items_ahead = !mq_items.is_empty();
    let doc_had_pending = current_doc
        .get("history")
        .and_then(Value::as_array)
        .is_some_and(|hist| {
            hist.iter().any(|entry| {
                entry.get("id").and_then(Value::as_str) != Some(turn_id)
                    && history_entry_in_flight(entry)
            })
        });
    let paused_queue = current_doc
        .get("meta")
        .and_then(|m| m.get("queuePaused"))
        .and_then(Value::as_bool)
        == Some(true);
    let roost_busy = reconstruct_roost_entries_with_options(effective_roost, roost_opts)
        .iter()
        .any(|entry| {
            entry.get("id").and_then(Value::as_str) != Some(turn_id)
                && history_entry_in_flight(entry)
        });
    Ok(queue_had_items_ahead || doc_had_pending || paused_queue || roost_busy)
}

/// Executes a direct (non-queued) Roost `sendTurn` write into `{ws}:sh:{sid}` (`REQ-WRITE-08`).
///
/// Ordering invariant:
/// 1. Persist `humanInputReceipts` in `:s:<sid>` and seal turn into local `{ws}:sh:{sid}`.
/// 2. Record `UnconfirmedUpload` in `lody_mc_supp_v1`, mark upload in-flight and `uncertain_input`.
/// 3. Confirm `[roost_room, doc_room]` FIRST (`include_meta = false`).
/// 4. On `WriteBlocked`/`Terminal` set `last_error_403 = true`, keep `uncertain_input`, skip `:meta`,
///    and return `Unknown`; on `OfflineOrTimeout` keep `UnconfirmedUpload` + `uncertain_input`,
///    skip `:meta`, and return `Unknown`.
/// 5. On `Confirmed` clear room `UnconfirmedUpload`, monotonically update `:meta.latestUserMsgId`,
///    confirm `[:meta]` upload (returning `Unknown` with `uncertain_input` if unconfirmed), then
///    clear `uncertain_input`, send best-effort `session/dispatch-turn`, and return `Accepted`.
pub(crate) async fn send_roost_direct_turn(
    ctx: RoostSendTurnContext<'_>,
) -> PortResult<SendTurnResult> {
    let (writer_seed_b64, owner_hex) = match load_roost_writer_identity(ctx.runtime).await {
        Ok(id) => id,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = super::roost_access::resolve_canonical_forbidden_reason(
                ctx.runtime,
                ctx.ws,
                &err.message,
                false,
            )
            .await;
            return Ok(SendTurnResult::NotSent {
                reason,
                id: Some(ctx.turn_id),
            });
        }
        Err(err) => return Err(err),
    };
    if let Some(block_reason) =
        super::roost_access::check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await
    {
        return Ok(SendTurnResult::NotSent {
            reason: block_reason,
            id: Some(ctx.turn_id),
        });
    }
    let already_confirmed_primary = ctx.existing_confirmed_primary.is_some();
    let receipt_doc = if already_confirmed_primary {
        let (_, existing_doc) = read_session_doc_root(ctx.doc, ReadMode::LocalOnly).await?;
        let has_any_receipt = existing_doc
            .get("humanInputReceipts")
            .and_then(|m| m.get(&ctx.turn_id))
            .is_some();
        if has_any_receipt {
            existing_doc
        } else {
            match persist_roost_control_receipt(
                ctx.runtime,
                ctx.ws,
                ctx.doc,
                &ctx.turn_id,
                ctx.user_id,
                None,
            )
            .await
            {
                Ok(doc) => doc,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason = super::roost_access::resolve_canonical_forbidden_reason(
                        ctx.runtime,
                        ctx.ws,
                        &err.message,
                        false,
                    )
                    .await;
                    return Ok(SendTurnResult::NotSent {
                        reason,
                        id: Some(ctx.turn_id),
                    });
                }
                Err(err) => return Err(err),
            }
        }
    } else {
        match persist_roost_control_receipt(
            ctx.runtime,
            ctx.ws,
            ctx.doc,
            &ctx.turn_id,
            ctx.user_id,
            None,
        )
        .await
        {
            Ok(doc) => doc,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason = super::roost_access::resolve_canonical_forbidden_reason(
                    ctx.runtime,
                    ctx.ws,
                    &err.message,
                    false,
                )
                .await;
                return Ok(SendTurnResult::NotSent {
                    reason,
                    id: Some(ctx.turn_id),
                });
            }
            Err(err) => return Err(err),
        }
    };
    let normalized_cfg =
        normalize_roost_input_config(ctx.input_config, ctx.composed_text, ctx.meta_fields);
    let write_res = if let Some(confirmed_tid) = ctx.existing_confirmed_primary {
        AtomicRoostWriteResult {
            turn_id_hex: Some(confirmed_tid),
            sealed_hash: None,
            replayed: true,
        }
    } else {
        let roost_entry = build_roost_user_entry(RoostUserEntryInput {
            turn_id: &ctx.turn_id,
            user_id: ctx.user_id,
            timestamp: ctx.iso,
            input_config: &normalized_cfg,
            fallback_prompt: ctx.composed_text,
            author: None,
            user_name: None,
            e2ee_intent: ctx.e2ee_intent,
            derived_from: None,
            background_task_id: ctx.background_task_id,
            is_steer: false,
            meta_fields: ctx.meta_fields,
        });
        let envelope = build_lody_message_envelope(&ctx.turn_id, "primary", &roost_entry);
        let key_b64 = roost_binding_key_b64("message", &ctx.turn_id, "primary");
        if let Some(block_reason) =
            super::roost_access::check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await
        {
            return Ok(SendTurnResult::NotSent {
                reason: block_reason,
                id: Some(ctx.turn_id),
            });
        }
        match atomic_write_and_seal_roost_turn(
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &writer_seed_b64,
            &key_b64,
            &envelope,
        )
        .await
        {
            Ok(res) => res,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason = super::roost_access::resolve_canonical_forbidden_reason(
                    ctx.runtime,
                    ctx.ws,
                    &err.message,
                    false,
                )
                .await;
                return Ok(SendTurnResult::NotSent {
                    reason,
                    id: Some(ctx.turn_id),
                });
            }
            Err(err) => return Err(err),
        }
    };

    let remote_configured = ctx.session_coord.is_remote_configured();
    let cloud_synced = remote_configured || ctx.runtime.remote_streams_configured();
    let should_track_unconfirmed = if !cloud_synced || already_confirmed_primary {
        false
    } else if !write_res.replayed {
        true
    } else {
        let already_suppressed = match write_res.turn_id_hex.as_deref() {
            Some(tid) => {
                let roost = ctx.ns.roost(session_roost_id(ctx.ws, ctx.sid));
                load_suppressed_turn_ids(&roost)
                    .await
                    .map(|set| set.contains(&tid.to_ascii_lowercase()))
                    .unwrap_or(false)
            }
            None => false,
        };
        already_suppressed
            || super::roost_ops::roost_stream_has_pending_outbox_or_block(ctx.ns, ctx.ws, ctx.sid)
                .await
    };
    let in_flight_guard = should_track_unconfirmed.then(|| {
        InFlightUploadGuard::new(ctx.session_coord, ctx.sid, write_res.turn_id_hex.as_deref())
    });
    if should_track_unconfirmed
        && let Err(err) = record_roost_unconfirmed_upload(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            write_res.turn_id_hex.as_deref(),
            "user_turn",
            &ctx.turn_id,
            ctx.now_ms,
            false,
        )
        .await
    {
        drop(in_flight_guard);
        ctx.session_coord
            .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
        ctx.session_coord
            .set_doc_value_and_flush(ctx.sid, receipt_doc);
        let reason =
            super::roost_access::resolve_post_commit_error_reason(ctx.runtime, ctx.ws, &err).await;
        drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason: Some(reason),
        });
    }
    ctx.session_coord
        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, receipt_doc);

    let encrypted = matches!(
        ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let target_rooms = session_roost_and_doc_rooms(ctx.ws, ctx.sid);
    let upload = Box::pin(confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &target_rooms,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    if let Some(guard) = in_flight_guard {
        guard.finish();
    }

    match upload {
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            if should_track_unconfirmed
                && let Err(err) = record_roost_unconfirmed_upload(
                    ctx.runtime,
                    ctx.ns,
                    ctx.ws,
                    ctx.sid,
                    write_res.turn_id_hex.as_deref(),
                    "user_turn",
                    &ctx.turn_id,
                    ctx.now_ms,
                    true,
                )
                .await
            {
                lody_telemetry::tracing::warn!(
                    session_id = %ctx.sid.0,
                    error = %err.message,
                    "record_roost_unconfirmed_upload(403) failed in send_roost_direct_turn"
                );
            }
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(reason),
            })
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason,
            })
        }
        RoostUploadOutcome::Confirmed => {
            if cloud_synced
                && let Err(err) = clear_roost_unconfirmed_uploads(
                    ctx.runtime,
                    ctx.ns,
                    ctx.ws,
                    ctx.sid,
                    ctx.session_coord,
                )
                .await
            {
                let reason = super::roost_access::resolve_post_commit_error_reason(
                    ctx.runtime,
                    ctx.ws,
                    &err,
                )
                .await;
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(reason),
                });
            }
            if let Some(block_reason) =
                super::roost_access::check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws)
                    .await
            {
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return Ok(SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(block_reason),
                });
            }
            let published_latest = match Box::pin(publish_roost_latest_user_msg_cas(
                ctx.runtime,
                ctx.ws,
                ctx.ns,
                ctx.sid,
                &ctx.turn_id,
                write_res.turn_id_hex.as_deref(),
                ctx.now_ms,
                remote_configured,
                encrypted,
                Some(owner_hex.as_str()),
            ))
            .await
            {
                Ok(published) => published,
                Err(err) => {
                    if err.kind == PortErrorKind::Forbidden {
                        let reason = super::roost_access::resolve_canonical_forbidden_reason(
                            ctx.runtime,
                            ctx.ws,
                            &err.message,
                            false,
                        )
                        .await;
                        drop(
                            Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await,
                        );
                        return Ok(SendTurnResult::Unknown {
                            id: ctx.turn_id,
                            reason: Some(reason),
                        });
                    }
                    return Err(err);
                }
            };
            let meta_upload = Box::pin(confirm_room_upload_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                &[RoomKey::meta()],
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            ))
            .await;
            match meta_upload {
                RoostUploadOutcome::Confirmed => {}
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                    drop(ctx.catalog_coord.flush_after_mutation().await);
                    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                    return Ok(SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason: Some(reason),
                    });
                }
                RoostUploadOutcome::OfflineOrTimeout { reason } => {
                    drop(ctx.catalog_coord.flush_after_mutation().await);
                    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                    return Ok(SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason,
                    });
                }
            }
            ctx.session_coord
                .clear_uncertain_input(ctx.sid, &ctx.turn_id);
            let should_dispatch = if published_latest {
                true
            } else if let Ok((_, fresh_meta)) =
                load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await
            {
                trimmed_str(fresh_meta.get("latestUserMsgId")).as_deref()
                    == Some(ctx.turn_id.as_str())
                    && trimmed_str(fresh_meta.get("lastHandledUserMsgId")).as_deref()
                        != Some(ctx.turn_id.as_str())
                    && trimmed_str(fresh_meta.get("settledActivationUserMsgId")).as_deref()
                        != Some(ctx.turn_id.as_str())
                    && trimmed_str(fresh_meta.get("lastCanceledTurn")).as_deref()
                        != Some(ctx.turn_id.as_str())
            } else {
                false
            };
            let mut rpc_accepted = (!should_dispatch).then_some(false);
            if should_dispatch
                && !ctx.target_machine_id.is_empty()
                && let Ok(reply) = best_effort_feature_rpc(
                    ctx.runtime,
                    ctx.ws,
                    ctx.target_machine_id,
                    "session/dispatch-turn",
                    json!({
                        "sessionId": ctx.sid.0,
                        "userTurnId": ctx.turn_id,
                        "userId": ctx.user_id,
                        "timestamp": ctx.iso,
                        "inputConfig": normalized_cfg,
                    }),
                )
                .await
            {
                let accepted = reply.get("accepted").and_then(Value::as_bool) == Some(true);
                if accepted {
                    ctx.session_coord
                        .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
                }
                rpc_accepted = Some(accepted);
            }
            super::flush_catalog_after_mutation_best_effort(
                ctx.catalog_coord,
                "sendTurn.roost_direct",
            )
            .await;
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            Ok(SendTurnResult::Accepted {
                id: ctx.turn_id,
                rpc_accepted,
            })
        }
    }
}

/// Promotes a queued `:s:<sid>` `mq` item into the session's Roost stream for
/// `manageMessageQueue(send)` (`REQ-WRITE-10`, `REQ-WRITE-07`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn promote_roost_queued_item_to_stream(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    meta_fields: &BTreeMap<String, Value>,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    item_id: &str,
    now_ms: u64,
) -> PortResult<ManageMessageQueueResult> {
    let (_, root_val) =
        match super::roost_access::read_session_doc_root_strict(runtime, ns, ws, sid).await {
            Ok(pair) => pair,
            Err(err) if err.kind == PortErrorKind::NotFound => {
                (loro_repo_client::loro_repo_types::TxId::ZERO, Value::Null)
            }
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason = super::roost_access::resolve_canonical_forbidden_reason(
                    runtime,
                    ws,
                    &err.message,
                    false,
                )
                .await;
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some(reason),
                });
            }
            Err(err) => return Err(err),
        };
    let mq = root_val
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let Some(item) = mq
        .iter()
        .enumerate()
        .find_map(|(i, entry)| mq_item_matches_id(entry, i, item_id).then_some(entry))
    else {
        return Ok(ManageMessageQueueResult {
            state: ManageMessageQueueResultState::Gone,
            reason: None,
        });
    };

    let stable_mq_key = mq_item_turn_id(item).unwrap_or(item_id).to_string();
    let burned_primary = match peek_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
    {
        Ok(rec) => rec,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = super::roost_access::resolve_canonical_forbidden_reason(
                runtime,
                ws,
                &err.message,
                false,
            )
            .await;
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(reason),
            });
        }
        Err(err) => return Err(err),
    };

    let raw_input_config = item
        .get("acpSessionConfig")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");
    let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    let input_config =
        normalize_roost_input_config(&raw_input_config, fallback_prompt, meta_fields);

    let identity = match resolve_promoted_mq_turn_identity(
        runtime,
        ws,
        &root_val,
        item,
        item_id,
        burned_primary.is_some(),
        &raw_input_config,
        &input_config,
        now_ms,
    )
    .await
    {
        Ok(identity) => identity,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = super::roost_access::resolve_canonical_forbidden_reason(
                runtime,
                ws,
                &err.message,
                false,
            )
            .await;
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(reason),
            });
        }
        Err(err) => return Err(err),
    };

    let e2ee_intent = match resolve_roost_e2ee_intent(
        runtime,
        ws,
        &machine_id,
        sid,
        &identity.turn_id,
        &raw_input_config,
        &input_config,
        identity.existing_intent,
    )
    .await
    {
        Ok(intent) => intent,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = super::roost_access::resolve_canonical_forbidden_reason(
                runtime,
                ws,
                &err.message,
                false,
            )
            .await;
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(reason),
            });
        }
        Err(err) if err.kind == PortErrorKind::InvalidInput => {
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(err.message),
            });
        }
        Err(err) => return Err(err),
    };

    let (writer_seed_b64, owner_hex) = match load_roost_writer_identity(runtime).await {
        Ok(id) => id,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = super::roost_access::resolve_canonical_forbidden_reason(
                runtime,
                ws,
                &err.message,
                false,
            )
            .await;
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(reason),
            });
        }
        Err(err) => return Err(err),
    };
    let remote_configured = session_coord.is_remote_configured();
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );

    // Step A: Persist `humanInputReceipts` in `:s:<sid>` and confirm `[doc]` BEFORE writing Roost
    // so workspace-level 403 / offline exits cleanly with 0 Roost writes.
    if let Some(block_reason) =
        super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
    {
        return Ok(ManageMessageQueueResult {
            state: ManageMessageQueueResultState::Rejected,
            reason: Some(block_reason),
        });
    }
    let receipt_doc = match persist_roost_control_receipt(
        runtime,
        ws,
        doc,
        &identity.turn_id,
        &identity.user_id,
        None,
    )
    .await
    {
        Ok(doc) => doc,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = super::roost_access::resolve_canonical_forbidden_reason(
                runtime,
                ws,
                &err.message,
                false,
            )
            .await;
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(reason),
            });
        }
        Err(err) => return Err(err),
    };
    session_coord.set_doc_value_and_flush(sid, receipt_doc);
    let doc_room = RoomKey::doc(session_doc_id(sid));
    let doc_pre_upload = Box::pin(confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    match doc_pre_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason: Some(reason),
            });
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason,
            });
        }
    }

    // Step B: ONLY AFTER Step A `[doc]` upload confirms and custody/stop/role remain writable,
    // write & seal any idempotent `T_sup` retiring a burned primary, then atomically write & seal
    // `T_new`, track `UnconfirmedUpload`, and confirm `[roost]`.
    // Human promotion drops `derivedFrom` so member-signed entries pass TS/Rust E2EE verification.
    if let Some(block_reason) =
        super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
    {
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(ManageMessageQueueResult {
            state: ManageMessageQueueResultState::Unknown,
            reason: Some(block_reason),
        });
    }
    if let Some(ref burned) = burned_primary {
        if let Err(err) =
            retire_burned_primary_supersession(ns, ws, sid, &writer_seed_b64, burned).await
        {
            let reason =
                super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason: Some(reason),
            });
        }
        if let Some(block_reason) =
            super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
        {
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason: Some(block_reason),
            });
        }
    }
    let roost_entry = build_roost_user_entry(RoostUserEntryInput {
        turn_id: &identity.turn_id,
        user_id: &identity.user_id,
        timestamp: &identity.timestamp,
        input_config: &input_config,
        fallback_prompt,
        author: identity.author.as_ref(),
        user_name: identity.user_name.as_deref(),
        e2ee_intent: e2ee_intent.as_deref(),
        derived_from: None,
        background_task_id: item.get("backgroundTaskId").and_then(Value::as_str),
        is_steer: false,
        meta_fields,
    });
    let envelope = build_lody_message_envelope(&identity.turn_id, "primary", &roost_entry);
    let key_b64 = roost_binding_key_b64("message", &identity.turn_id, "primary");
    let write_res =
        match atomic_write_and_seal_roost_turn(ns, ws, sid, &writer_seed_b64, &key_b64, &envelope)
            .await
        {
            Ok(res) => res,
            Err(err) => {
                let reason =
                    super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some(reason),
                });
            }
        };

    let cloud_synced = remote_configured || runtime.remote_streams_configured();
    let in_flight_guard = cloud_synced
        .then(|| InFlightUploadGuard::new(session_coord, sid, write_res.turn_id_hex.as_deref()));
    if cloud_synced
        && let Err(err) = record_roost_unconfirmed_upload(
            runtime,
            ns,
            ws,
            sid,
            write_res.turn_id_hex.as_deref(),
            "user_turn",
            &identity.turn_id,
            now_ms,
            false,
        )
        .await
    {
        drop(in_flight_guard);
        session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
        let reason = super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(ManageMessageQueueResult {
            state: ManageMessageQueueResultState::Unknown,
            reason: Some(reason),
        });
    }

    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
    let roost_upload = Box::pin(confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[roost_room],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    if let Some(guard) = in_flight_guard {
        guard.finish();
    }

    match roost_upload {
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            // Roost-only 403: keep `mq`, mark `last_error_403 = true`, and record burned primary
            // keyed by stable `mq` item ID so subsequent save/remove/send/steer retires `T_old`.
            if let Err(err) = record_roost_unconfirmed_upload(
                runtime,
                ns,
                ws,
                sid,
                write_res.turn_id_hex.as_deref(),
                "user_turn",
                &identity.turn_id,
                now_ms,
                true,
            )
            .await
            {
                lody_telemetry::tracing::warn!(
                    session_id = %sid.0,
                    error = %err.message,
                    "record_roost_unconfirmed_upload(403) failed in promote_roost_queued_item_to_stream"
                );
            }
            if let Err(err) = record_roost_burned_primary(
                runtime,
                ns,
                ws,
                sid,
                &stable_mq_key,
                &write_res,
                now_ms,
            )
            .await
            {
                lody_telemetry::tracing::warn!(
                    session_id = %sid.0,
                    error = %err.message,
                    "record_roost_burned_primary failed in promote_roost_queued_item_to_stream"
                );
            }
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason: Some(reason),
            })
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            // `T_new` (`status: "pending"`) is already in local SQLite outbox; mark uncertain
            // input first, skip local SQLite `mq`/burn mutations if custody/stop/role blocked
            // writes mid-call, and otherwise clear any retired burn entry + CAS-remove `mq`.
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            if let Some(block_reason) =
                super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
            {
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some(block_reason),
                });
            }
            if burned_primary.is_some()
                && let Err(err) =
                    clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
            {
                let fail_reason =
                    super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some(fail_reason),
                });
            }
            match remove_mq_item_doc_cas(runtime, ws, doc, ReadMode::LocalOnly, item_id, false)
                .await
            {
                Ok(post_mq_doc) => {
                    session_coord.set_doc_value_and_flush(sid, post_mq_doc);
                }
                Err(err) => {
                    let final_reason = if err.kind == PortErrorKind::Forbidden {
                        Some(
                            super::roost_access::resolve_canonical_forbidden_reason(
                                runtime,
                                ws,
                                &err.message,
                                false,
                            )
                            .await,
                        )
                    } else {
                        reason.or(Some(err.message))
                    };
                    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    return Ok(ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Unknown,
                        reason: final_reason,
                    });
                }
            }
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason,
            })
        }
        RoostUploadOutcome::Confirmed => {
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            if cloud_synced
                && let Err(err) =
                    clear_roost_unconfirmed_uploads(runtime, ns, ws, sid, session_coord).await
            {
                let fail_reason =
                    super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some(fail_reason),
                });
            }
            if let Some(block_reason) =
                super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
            {
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some(block_reason),
                });
            }
            if burned_primary.is_some()
                && let Err(err) =
                    clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
            {
                let fail_reason =
                    super::roost_access::resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some(fail_reason),
                });
            }

            // `[roost]` is ALREADY `Confirmed` on cloud and `v2_sync_outbox` has zero `:meta`
            // rows: CAS-remove `mq` and confirm `[doc_room]` upload BEFORE writing `:meta` so a
            // `:meta`-only failure can never head-of-line block cloud `mq` deletion (`REQ-WRITE-10`).
            let post_mq_doc =
                match remove_mq_item_doc_cas(runtime, ws, doc, ReadMode::LocalOnly, item_id, true)
                    .await
                {
                    Ok(doc_val) => doc_val,
                    Err(err) => {
                        let fail_reason = if err.kind == PortErrorKind::Forbidden {
                            super::roost_access::resolve_canonical_forbidden_reason(
                                runtime,
                                ws,
                                &err.message,
                                false,
                            )
                            .await
                        } else {
                            err.message
                        };
                        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                        return Ok(ManageMessageQueueResult {
                            state: ManageMessageQueueResultState::Unknown,
                            reason: Some(fail_reason),
                        });
                    }
                };
            session_coord.set_doc_value_and_flush(sid, post_mq_doc);

            let doc_post_upload = Box::pin(confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                &[doc_room],
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            ))
            .await;
            match doc_post_upload {
                RoostUploadOutcome::Confirmed => {}
                RoostUploadOutcome::Terminal { reason }
                | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    return Ok(ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Unknown,
                        reason: Some(reason),
                    });
                }
                RoostUploadOutcome::OfflineOrTimeout { reason } => {
                    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                    return Ok(ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Unknown,
                        reason,
                    });
                }
            }

            if let Some(block_reason) =
                super::roost_access::check_mid_call_local_write_block_reason(runtime, ws).await
            {
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some(block_reason),
                });
            }

            let meta_failure: Option<Option<String>> =
                match Box::pin(publish_roost_latest_user_msg_cas(
                    runtime,
                    ws,
                    ns,
                    sid,
                    &identity.turn_id,
                    write_res.turn_id_hex.as_deref(),
                    now_ms,
                    remote_configured,
                    encrypted,
                    Some(owner_hex.as_str()),
                ))
                .await
                {
                    Ok(_) => {
                        let meta_upload = Box::pin(confirm_room_upload_bounded(
                            runtime,
                            ns,
                            ws,
                            sid,
                            &[RoomKey::meta()],
                            remote_configured,
                            ROOST_UPLOAD_ACK_TIMEOUT_MS,
                        ))
                        .await;
                        match meta_upload {
                            RoostUploadOutcome::Confirmed => None,
                            RoostUploadOutcome::Terminal { reason }
                            | RoostUploadOutcome::WriteBlocked { reason, .. } => Some(Some(reason)),
                            RoostUploadOutcome::OfflineOrTimeout { reason } => Some(reason),
                        }
                    }
                    Err(err) => Some(Some(if err.kind == PortErrorKind::Forbidden {
                        super::roost_access::resolve_canonical_forbidden_reason(
                            runtime,
                            ws,
                            &err.message,
                            false,
                        )
                        .await
                    } else {
                        err.message
                    })),
                };

            if let Some(reason) = meta_failure {
                drop(catalog_coord.flush_after_mutation().await);
                drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
                return Ok(ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason,
                });
            }

            session_coord.clear_uncertain_input(sid, &identity.turn_id);
            if !machine_id.is_empty()
                && let Ok(reply) = best_effort_feature_rpc(
                    runtime,
                    ws,
                    &machine_id,
                    "session/dispatch-turn",
                    json!({
                        "sessionId": sid.0,
                        "userTurnId": identity.turn_id,
                        "userId": identity.user_id,
                        "timestamp": identity.timestamp,
                        "inputConfig": input_config,
                    }),
                )
                .await
                && reply.get("accepted").and_then(Value::as_bool) == Some(true)
            {
                session_coord.mark_rpc_delivered(sid, identity.turn_id.clone());
            }
            super::flush_catalog_after_mutation_best_effort(
                catalog_coord,
                "manageMessageQueue.roost_send",
            )
            .await;
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Ok,
                reason: None,
            })
        }
    }
}

/// Outcome of writing and confirming a `createSession` initial Roost turn (`REQ-WRITE-11`).
pub(crate) enum InitialTurnWriteOutcome {
    Confirmed { normalized_cfg: Value },
    Unconfirmed,
}

/// Persists `humanInputReceipts`, atomically writes & seals the initial Roost `primary` turn,
/// tracks `UnconfirmedUpload` in `lody_mc_supp_v1`, and confirms upload of `[roost_room, doc_room]`
/// BEFORE `:meta` (`latestUserMsgId`) is published (`REQ-WRITE-11`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_and_sync_roost_initial_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    remote_configured: bool,
    machine_id: &str,
    turn_id: &str,
    user_id: &str,
    now_ms: u64,
    iso: &str,
    composed_text: &str,
    raw_input_config: &Value,
    existing_intent: Option<String>,
    meta_kv: &BTreeMap<String, Value>,
    writer_seed_b64: &str,
) -> PortResult<InitialTurnWriteOutcome> {
    let normalized_cfg = normalize_roost_input_config(raw_input_config, composed_text, meta_kv);
    let intent_opt = match resolve_roost_e2ee_intent(
        runtime,
        ws,
        machine_id,
        sid,
        turn_id,
        raw_input_config,
        &normalized_cfg,
        existing_intent,
    )
    .await
    {
        Ok(intent) => intent,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            return Ok(InitialTurnWriteOutcome::Unconfirmed);
        }
        Err(err) => return Err(err),
    };
    if super::roost_access::check_mid_call_local_write_block_reason(runtime, ws)
        .await
        .is_some()
    {
        return Ok(InitialTurnWriteOutcome::Unconfirmed);
    }
    match persist_roost_control_receipt(runtime, ws, doc, turn_id, user_id, None).await {
        Ok(_) => {}
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            return Ok(InitialTurnWriteOutcome::Unconfirmed);
        }
        Err(err) => return Err(err),
    }
    let roost_entry = build_roost_user_entry(RoostUserEntryInput {
        turn_id,
        user_id,
        timestamp: iso,
        input_config: &normalized_cfg,
        fallback_prompt: composed_text,
        author: None,
        user_name: None,
        e2ee_intent: intent_opt.as_deref(),
        derived_from: None,
        background_task_id: None,
        is_steer: false,
        meta_fields: meta_kv,
    });
    let envelope = build_lody_message_envelope(turn_id, "primary", &roost_entry);
    let key_b64 = roost_binding_key_b64("message", turn_id, "primary");
    if super::roost_access::check_mid_call_local_write_block_reason(runtime, ws)
        .await
        .is_some()
    {
        return Ok(InitialTurnWriteOutcome::Unconfirmed);
    }
    let write_res =
        match atomic_write_and_seal_roost_turn(ns, ws, sid, writer_seed_b64, &key_b64, &envelope)
            .await
        {
            Ok(res) => res,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return Ok(InitialTurnWriteOutcome::Unconfirmed);
            }
            Err(err) => return Err(err),
        };

    let cloud_synced = remote_configured || runtime.remote_streams_configured();
    let in_flight_guard = cloud_synced
        .then(|| InFlightUploadGuard::new(session_coord, sid, write_res.turn_id_hex.as_deref()));
    if cloud_synced {
        match record_roost_unconfirmed_upload(
            runtime,
            ns,
            ws,
            sid,
            write_res.turn_id_hex.as_deref(),
            "user_turn",
            turn_id,
            now_ms,
            false,
        )
        .await
        {
            Ok(()) => {}
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                return Ok(InitialTurnWriteOutcome::Unconfirmed);
            }
            Err(err) => return Err(err),
        }
    }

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
    if let Some(guard) = in_flight_guard {
        guard.finish();
    }

    match upload {
        RoostUploadOutcome::Confirmed => {
            if cloud_synced {
                match clear_roost_unconfirmed_uploads(runtime, ns, ws, sid, session_coord).await {
                    Ok(()) => {}
                    Err(err) if err.kind == PortErrorKind::Forbidden => {
                        return Ok(InitialTurnWriteOutcome::Unconfirmed);
                    }
                    Err(err) => return Err(err),
                }
            }
            Ok(InitialTurnWriteOutcome::Confirmed { normalized_cfg })
        }
        RoostUploadOutcome::OfflineOrTimeout { .. } => Ok(InitialTurnWriteOutcome::Unconfirmed),
        RoostUploadOutcome::Terminal { .. } | RoostUploadOutcome::WriteBlocked { .. } => {
            match record_roost_unconfirmed_upload(
                runtime,
                ns,
                ws,
                sid,
                write_res.turn_id_hex.as_deref(),
                "user_turn",
                turn_id,
                now_ms,
                true,
            )
            .await
            {
                Ok(()) => {}
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return Ok(InitialTurnWriteOutcome::Unconfirmed);
                }
                Err(err) => return Err(err),
            }
            Ok(InitialTurnWriteOutcome::Unconfirmed)
        }
    }
}

/// Confirms remote `:meta` upload and dispatches the fast-path `session/dispatch-turn` wake RPC
/// after `:meta` is published for an uploaded `createSession` initial turn.
///
/// Returns `(upload_outcome, rpc_accepted)` so the caller can invoke
/// `session_coord.mark_rpc_delivered` strictly AFTER `session_coord.open_session(...)`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn dispatch_roost_initial_turn_rpc(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    machine_id: &str,
    turn_id: &str,
    user_id: &str,
    iso: &str,
    input_config: &Value,
) -> (RoostUploadOutcome, bool) {
    let meta_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[RoomKey::meta()],
        session_coord.is_remote_configured(),
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    if meta_upload != RoostUploadOutcome::Confirmed {
        return (meta_upload, false);
    }
    session_coord.clear_uncertain_input(sid, turn_id);
    let rpc_accepted = !machine_id.is_empty()
        && best_effort_feature_rpc(
            runtime,
            ws,
            machine_id,
            "session/dispatch-turn",
            json!({
                "sessionId": sid.0,
                "userTurnId": turn_id,
                "userId": user_id,
                "timestamp": iso,
                "inputConfig": input_config,
            }),
        )
        .await
        .ok()
        .and_then(|reply| reply.get("accepted").and_then(Value::as_bool))
            == Some(true);
    (RoostUploadOutcome::Confirmed, rpc_accepted)
}

#[cfg(test)]
#[path = "roost_write_tests.rs"]
mod tests;
