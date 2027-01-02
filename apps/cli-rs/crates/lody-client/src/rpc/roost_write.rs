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
    RawRoostTurn, RoostProjectionOptions, SendTurnResult, mq_item_matches_id, mq_item_turn_id,
    reconstruct_roost_entries_with_options,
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
use super::roost_upload_confirm::RoostPendingUploadTracker;
use super::steer::{build_human_author, history_items_from_input_config, push_map_entry_set_op};
use super::turns::sign_member_turn;
use super::turns_helpers::entries_have_in_flight;
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    load_session_meta_fields_cas, now_iso, read_session_doc_root, require_user_id, roost_owner_hex,
    trimmed_str, wire_value_from_json,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::e2ee_runtime::{ROOST_WRITER_OWNER, turn_execution_content};
use crate::error::map_client_err;
use crate::host_bridge::{EncryptedTurnAction, EncryptedTurnTarget};
use crate::rooms::{json_from_wire_value, session_doc_id, session_roost_id};
use crate::roost_index_client::{
    clear_room_unconfirmed_uploads_matching, ensure_client_roost_index_caught_up,
    load_suppressed_turn_ids, resolve_authoritative_primary_turn_ids,
};
use crate::roost_turns::{RoostPrimary, authoritative_replies, read_entries};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::util::random_uuid_v4;

/// Bounded wait budget for confirming Roost upload to Loro Streams on direct send.
pub(crate) const ROOST_UPLOAD_ACK_TIMEOUT_MS: u64 = 15_000;

const CLIENT_ONCE_RECEIPTS_TABLE: &str = "lody_client_once_receipts";
pub(crate) const CLIENT_ONCE_TURNS_TABLE: &str = "lody_client_once_turns";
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

/// Loads this installation's Roost owner ID as `(base64, lowercase hex)`.
pub(crate) async fn load_roost_writer_identity(
    runtime: &LodyClientRuntime,
) -> PortResult<(String, String)> {
    let reply = runtime
        .e2ee_engine()
        .execute_s5_rpc(ROOST_WRITER_OWNER, json!({}))
        .await?;
    let owner_b64 = trimmed_str(reply.get("ownerB64"))
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "roost_writer_owner_unavailable"))?;
    let owner_hex = roost_owner_hex(&owner_b64)?;
    Ok((owner_b64, owner_hex))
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

/// Returns `true` when an existing `e2eeIntent` can be safely reused because the canonical
/// signed digest (`turn_execution_content`) of `raw_input_config` equals `normalized_input_config`.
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

/// Unified caller-authorship takeover assessment for promoting or steering a queued Roost `mq` item.
///
/// Preserves original `userId`/`author`/`userName`/`e2eeIntent` ONLY when an unpaused, unburned,
/// non-`derivedFrom` item already carries a matching `humanInputReceipts[id].userId` and does not
/// require re-signing `e2eeIntent`. Otherwise, the active caller takes full authorship so
/// cross-member receipt forgery and signer/author divergence are impossible.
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

/// Resolved Roost turn identity and authorship when promoting or steering an `mq` item into Roost
/// (`REQ-WRITE-04`, `REQ-WRITE-05`, `REQ-WRITE-07`, `REQ-WRITE-10`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn resolve_roost_promoted_mq_turn_identity(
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
        // An earlier resend can itself have been paused by a later Stop. Unconditionally prepend
        // `queue-resend:` so Operation Inbox cancellation tombstones never drop a double-paused item.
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

/// Resolved turn identity and authorship when promoting or steering an `mq` entry into Roost.
///
/// Handles P0-3 (paused items after Stop reuse a permanently canceled Operation Inbox ID, so they
/// MUST mint `queue-resend:{original_turn_id}`, attribute to the resending user with a fresh
/// timestamp, and force fresh `e2eeIntent` signing) and P1-5 (machine-authored `derivedFrom` items
/// promoted/steered by a human must drop `derivedFrom` and re-sign with the member key).
pub(crate) struct PromotedMqIdentity {
    pub turn_id: String,
    pub user_id: String,
    pub timestamp: String,
    pub existing_intent: Option<String>,
    pub author: Option<Value>,
    pub user_name: Option<String>,
}

pub(crate) async fn resolve_promoted_mq_turn_identity(
    runtime: &LodyClientRuntime,
    item: &Value,
    fallback_id: &str,
    now_ms: u64,
) -> PortResult<PromotedMqIdentity> {
    let base_id = mq_item_turn_id(item).unwrap_or(fallback_id);
    let is_paused = item.get("paused").and_then(Value::as_bool) == Some(true);
    let has_derived_from = item.get("derivedFrom").is_some_and(|v| !v.is_null());

    if is_paused {
        let turn_id = if base_id.starts_with("queue-resend:") {
            base_id.to_string()
        } else {
            format!("queue-resend:{base_id}")
        };
        let user_id = require_user_id(runtime, None).await?;
        Ok(PromotedMqIdentity {
            turn_id,
            user_id,
            timestamp: now_iso(now_ms),
            existing_intent: None,
            author: None,
            user_name: None,
        })
    } else {
        let user_id = match trimmed_str(item.get("userId")) {
            Some(id) => id,
            None => require_user_id(runtime, None).await?,
        };
        let timestamp = trimmed_str(item.get("timestamp")).unwrap_or_else(|| now_iso(now_ms));
        // Never reuse a machine-signed `derivedFrom` intent under a human-promoted entry.
        let existing_intent = if has_derived_from {
            None
        } else {
            trimmed_str(item.get("e2eeIntent"))
        };
        Ok(PromotedMqIdentity {
            turn_id: base_id.to_string(),
            user_id,
            timestamp,
            existing_intent,
            author: (!has_derived_from)
                .then(|| item.get("author").cloned())
                .flatten(),
            user_name: (!has_derived_from)
                .then(|| {
                    item.get("userName")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned)
                })
                .flatten(),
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
            16,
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
///
/// Compares exact values (`userId.trim()` and `targetId` + `mode == "native"`, matching TS
/// `session.ts:787-792`) so cross-member takeover or retargeted steers never skip overwriting
/// stale entries.
pub(crate) async fn persist_roost_control_receipt(
    doc: &DocHandle,
    mode: ReadMode,
    turn_id: &str,
    user_id: &str,
    steer_target_id: Option<&str>,
) -> PortResult<Value> {
    let trimmed_uid = user_id.trim();
    let steer_target = steer_target_id.map(str::trim).filter(|s| !s.is_empty());
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let has_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .and_then(|r| r.get("userId"))
            .and_then(Value::as_str)
            .map(str::trim)
            == Some(trimmed_uid);
        let has_link = match steer_target {
            None => true,
            Some(target_id) => root_val
                .get("lodySteerLinks")
                .and_then(|m| m.get(turn_id))
                .is_some_and(|link| {
                    link.get("targetId").and_then(Value::as_str).map(str::trim) == Some(target_id)
                        && link.get("mode").and_then(Value::as_str) == Some("native")
                }),
        };

        let mut ops = Vec::new();
        if !has_receipt {
            push_map_entry_set_op(
                &mut ops,
                &root_val,
                "humanInputReceipts",
                turn_id,
                json!({ "userId": trimmed_uid }),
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
        if (apply_doc_patch_cas(doc, ops, room_tx_id).await?).is_ok() {
            let (_, fresh) = read_session_doc_root(doc, mode).await?;
            return Ok(fresh);
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "roost control receipt conflicted after CAS retries",
    ))
}

/// CAS-removes a queued item matching `item_id` from `:s:<sid>` `mq`, clearing
/// `meta.queuePaused` when `unpause_queue` is set OR when removing the last paused item.
pub(crate) async fn remove_mq_item_doc_cas(
    doc: &DocHandle,
    mode: ReadMode,
    item_id: &str,
    unpause_queue: bool,
) -> PortResult<Value> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let mut ops = Vec::new();
        let Some(mq) = root_val.get("mq").and_then(Value::as_array) else {
            return Ok(root_val);
        };
        let Some(idx) = mq
            .iter()
            .position(|item| super::roost_steer::mq_item_matches_explicit_id(item, item_id))
        else {
            // Another writer may already have removed this row and paused its successor.
            return Ok(root_val);
        };
        ops.push(json!({
            "op": "arr_splice",
            "path": ["mq"],
            "at": idx,
            "del": 1,
            "items": [],
        }));
        let removed_last_paused = !mq
            .iter()
            .enumerate()
            .any(|(i, item)| i != idx && item.get("paused").and_then(Value::as_bool) == Some(true));
        if (unpause_queue || removed_last_paused)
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

/// Snapshots the set of physical Roost turn IDs suppressed in `lody_mc_supp_v1` BEFORE calling
/// `confirm_room_upload_bounded`, so post-confirm clearing never deletes concurrent sibling writes.
pub(crate) async fn snapshot_pre_sync_suppressed_uploads(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<HashSet<String>> {
    let roost = ns.roost(session_roost_id(ws, sid));
    match load_suppressed_turn_ids(&roost).await {
        Ok(set) => Ok(set),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Clears only `pre_sync_suppressed` IDs from `lody_mc_supp_v1` (excluding any currently in-flight
/// uploads) after a confirmed `[roost]` upload.
pub(crate) async fn clear_pre_sync_roost_unconfirmed_uploads(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    pre_sync_suppressed: &HashSet<String>,
) -> PortResult<()> {
    if pre_sync_suppressed.is_empty() {
        return Ok(());
    }
    let roost = ns.roost(session_roost_id(ws, sid));
    match clear_room_unconfirmed_uploads_matching(&roost, pre_sync_suppressed, || {
        session_coord.in_flight_uploads_for(sid)
    })
    .await
    {
        Ok(_) => Ok(()),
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

pub(crate) async fn read_recorded_once_turn_id(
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
/// (`CreateOnce` + `SealOnce { expected_next_seq: 1 }`) with explicit causal `parents` and an
/// idempotency receipt so crashes never leave orphan turns and duplicate retries are idempotent.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn atomic_write_and_seal_roost_turn_with_parents(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    owner_b64: &str,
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
        owner_b64: owner_b64.to_string(),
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
/// (`CreateOnce` + `SealOnce { expected_next_seq: 1 }`) chaining causal `parents` from the newest
/// locally sealed turn when present.
pub(crate) async fn atomic_write_and_seal_roost_turn(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    owner_b64: &str,
    key_b64: &str,
    envelope: &Value,
) -> PortResult<AtomicRoostWriteResult> {
    let roost = ns.roost(session_roost_id(ws, sid));
    let parents = latest_sealed_parent(&roost).await;
    atomic_write_and_seal_roost_turn_with_parents(
        ns, ws, sid, owner_b64, key_b64, envelope, parents,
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

pub(crate) use super::roost_upload_confirm::{RoostUploadOutcome, confirm_room_upload_bounded};

/// Shared bounded 1-shot pull state across CAS retries for monotonic `:meta.latestUserMsgId`.
#[derive(Default)]
pub(crate) struct MonotonicLatestPullState {
    pub pulled_once: bool,
    pub pulled_for_biz: Option<String>,
    pub pull_failed: bool,
}

/// Outcome of comparing `target_primary_lower` against an existing `:meta.latestUserMsgId`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MonotonicLatestDecision {
    /// Safe to advance `:meta.latestUserMsgId` to the target turn.
    SetLatest,
    /// A strictly newer active turn already won `:meta.latestUserMsgId`; never regress it.
    KeepNewer,
    /// `other_biz` is absent locally and could not be verified online; fail closed without regressing.
    UnverifiedMissing,
}

/// Shared monotonic `:meta.latestUserMsgId` comparison (`REQ-WRITE-20`, `P1-2`) used by BOTH
/// `publish_roost_latest_user_msg_cas` and `session_sync_recovery::publish_pending_dispatch_meta_cas`
/// so recovery drains can never diverge or regress a peer's newer turn `u2` back to older `u1`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn evaluate_monotonic_latest_user_msg_for_other_biz<F, Fut>(
    roost: &RoostHandle,
    other_biz: &str,
    target_primary_lower: Option<&str>,
    cur_activity: u64,
    now_ms: u64,
    remote_configured: bool,
    read_only_offline: bool,
    encrypted: bool,
    owner_lower: Option<&str>,
    pull_state: &mut MonotonicLatestPullState,
    pull_roost_once: F,
) -> Result<MonotonicLatestDecision, crate::session_sync_roost::RoostReadError>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = PortResult<()>>,
{
    let empty_loaded = HashMap::new();
    ensure_client_roost_index_caught_up(roost, encrypted).await?;
    let suppressed = load_suppressed_turn_ids(roost).await?;
    let mut roost_opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex: owner_lower.map(ToOwned::to_owned),
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: None,
    };
    let other_set = HashSet::from([other_biz.to_string()]);
    let mut resolved =
        resolve_authoritative_primary_turn_ids(roost, &other_set, &empty_loaded, &roost_opts)
            .await?;

    let missing_locally = !resolved.authoritative.contains_key(other_biz)
        && !resolved.eliminated_business_ids.contains(other_biz);
    let mut unverified_missing = false;
    if missing_locally && remote_configured {
        if read_only_offline {
            unverified_missing = true;
        } else if !pull_state.pulled_once {
            pull_state.pulled_once = true;
            pull_state.pulled_for_biz = Some(other_biz.to_string());
            match pull_roost_once().await {
                Ok(()) => {
                    ensure_client_roost_index_caught_up(roost, encrypted).await?;
                    roost_opts.suppressed_turn_ids = load_suppressed_turn_ids(roost).await?;
                    resolved = resolve_authoritative_primary_turn_ids(
                        roost,
                        &other_set,
                        &empty_loaded,
                        &roost_opts,
                    )
                    .await?;
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return Err(crate::session_sync_roost::RoostReadError::Port(err));
                }
                Err(_) => {
                    pull_state.pull_failed = true;
                    unverified_missing = true;
                }
            }
        } else if pull_state.pull_failed || pull_state.pulled_for_biz.as_deref() != Some(other_biz)
        {
            unverified_missing = true;
        }
    }

    if let Some(cur_tid) = resolved.authoritative.get(other_biz) {
        let is_active_user =
            roost_turn_is_active_user_turn_raw(roost, cur_tid, other_biz, &roost_opts).await?;
        let allow = match target_primary_lower {
            Some(target_lower) => !(is_active_user && cur_tid.as_str() > target_lower),
            None => !is_active_user && cur_activity <= now_ms,
        };
        Ok(if allow {
            MonotonicLatestDecision::SetLatest
        } else {
            MonotonicLatestDecision::KeepNewer
        })
    } else if resolved.eliminated_business_ids.contains(other_biz) {
        Ok(MonotonicLatestDecision::SetLatest)
    } else if unverified_missing {
        Ok(MonotonicLatestDecision::UnverifiedMissing)
    } else if cur_activity <= now_ms {
        Ok(MonotonicLatestDecision::SetLatest)
    } else {
        Ok(MonotonicLatestDecision::KeepNewer)
    }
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

    let mut pull_state = MonotonicLatestPullState::default();

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = if prev_updated > 0 {
            now_ms.max(prev_updated.saturating_add(1))
        } else {
            now_ms
        };
        let cur_activity = fields
            .get("lastUserActivityAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_activity = cur_activity.max(now_ms);

        let cur_latest = trimmed_str(fields.get("latestUserMsgId"));
        let should_set_latest = match cur_latest {
            None => true,
            Some(ref id) if id == turn_id => false,
            Some(other_biz) if meta_fields_mark_turn_retired(&fields, &other_biz) => true,
            Some(other_biz) => {
                let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
                let decision = match evaluate_monotonic_latest_user_msg_for_other_biz(
                    &roost,
                    &other_biz,
                    target_primary_lower.as_deref(),
                    cur_activity,
                    now_ms,
                    remote_configured,
                    runtime.read_only_offline(),
                    encrypted,
                    owner_lower.as_deref(),
                    &mut pull_state,
                    || {
                        pull_room_strict_bounded(
                            runtime,
                            ns,
                            ws,
                            sid,
                            roost_room,
                            encrypted,
                            ROOST_RECOVERY_PULL_TIMEOUT_MS,
                            "roost_meta_cas_pull_timeout",
                        )
                    },
                )
                .await
                {
                    Ok(decision) => decision,
                    Err(err) => return Err(map_roost_read_error(runtime, ws, err).await),
                };
                decision == MonotonicLatestDecision::SetLatest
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
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(should_set_latest);
        }
    }

    Err(PortError::new(
        PortErrorKind::Conflict,
        "session_meta_latest_user_msg_cas_conflict",
    ))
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
}

impl EncryptedTurnTarget<'_> {
    pub(crate) fn matches(&self, ctx: &RoostSendTurnContext<'_>) -> bool {
        self.workspace == ctx.ws
            && self.session == ctx.sid
            && self.account == ctx.user_id
            && self.machine == ctx.target_machine_id
    }

    fn require_current(&self, ctx: &RoostSendTurnContext<'_>) -> PortResult<()> {
        if !self.matches(ctx)
            || !self.current(ctx.runtime.e2ee_engine().as_ref())
            || ctx.runtime.read_only_offline()
            || ctx.runtime.workspace_read_only_for(ctx.ws)
            || ctx.runtime.is_workspace_receive_halted(ctx.ws)
            || !ctx.runtime.workspace_remote_attached(ctx.ws)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_target_changed",
            ));
        }
        Ok(())
    }
}

/// Returns `true` only when `cur_tid` projects as an active, non-terminal user turn in Roost
/// (not `handled`/`canceled`/`cancelled`/`failed`/`delivery_unknown`, not an applied steer, and
/// without an authoritative completed assistant reply). `cur_tid` must be the authoritative primary
/// of `business_id`.
pub(crate) async fn roost_turn_is_active_user_turn_raw(
    roost: &RoostHandle,
    cur_tid: &str,
    business_id: &str,
    roost_opts: &RoostProjectionOptions,
) -> Result<bool, crate::session_sync_roost::RoostReadError> {
    // A completed reply ends the turn, so it is projected together with its replies.
    let mut primaries = vec![RoostPrimary::new(
        cur_tid.to_string(),
        Some(business_id.to_string()),
    )];
    primaries.extend(
        authoritative_replies(roost, business_id, roost_opts)
            .await?
            .into_iter()
            .map(|(tid, info)| RoostPrimary::new(tid, info.business_id)),
    );
    let entries: Vec<Value> = read_entries(roost, primaries, roost_opts)
        .await?
        .into_iter()
        .map(|p| p.entry)
        .collect();
    let has_user_row = entries.iter().any(|row| {
        row.get("role").and_then(Value::as_str) == Some("user")
            && row.get("id").and_then(Value::as_str) == Some(business_id)
    });
    Ok(has_user_row && !turn_is_terminal_in_history(&[&entries], business_id))
}

pub(crate) fn meta_fields_mark_turn_retired(
    meta_fields: &BTreeMap<String, Value>,
    id: &str,
) -> bool {
    trimmed_str(meta_fields.get("lastHandledUserMsgId")).as_deref() == Some(id)
        || trimmed_str(meta_fields.get("settledActivationUserMsgId")).as_deref() == Some(id)
        || trimmed_str(meta_fields.get("lastCanceledTurn")).as_deref() == Some(id)
        || trimmed_str(meta_fields.get("lastFailedUserMsgId")).as_deref() == Some(id)
        || super::roost_ops::meta_marks_missing_history(meta_fields, id)
}

fn meta_turn_is_retired(
    meta_fields: &BTreeMap<String, Value>,
    entry_slices: &[&[Value]],
    id: &str,
) -> bool {
    meta_fields_mark_turn_retired(meta_fields, id) || turn_is_terminal_in_history(entry_slices, id)
}

pub(crate) fn turn_is_terminal_in_history(entry_slices: &[&[Value]], id: &str) -> bool {
    let mut found_user_row = None;
    for entries in entry_slices {
        if entries.iter().any(|row| {
            row.get("role").and_then(Value::as_str) == Some("assistant")
                && row.get("userTurnId").and_then(Value::as_str) == Some(id)
                && (row.get("finished").and_then(Value::as_bool) == Some(true)
                    || row.get("endedAt").is_some_and(Value::is_number))
        }) {
            return true;
        }
        if found_user_row.is_none() {
            found_user_row = entries.iter().rev().find(|row| {
                row.get("role").and_then(Value::as_str) == Some("user")
                    && row.get("id").and_then(Value::as_str) == Some(id)
            });
        }
    }
    found_user_row.is_some_and(|row| {
        row.get("inputConfig")
            .and_then(|ic| ic.get("_lodyDeliveryKind"))
            .and_then(Value::as_str)
            == Some("steer")
            || matches!(
                row.get("status").and_then(Value::as_str),
                Some("handled" | "canceled" | "cancelled" | "failed" | "delivery_unknown")
            )
    })
}

fn meta_steer_is_suppressed_by_ledger(meta_fields: &BTreeMap<String, Value>, id: &str) -> bool {
    let op_id = format!("steer:{id}");
    meta_fields
        .get("steerOperationLedger")
        .and_then(|ledger| ledger.get(&op_id))
        .filter(|op| op.get("phase").and_then(Value::as_str) != Some("prepared"))
        .is_some_and(|op| {
            op.get("cancellationPolicy").and_then(Value::as_str) == Some("preserve")
                || matches!(
                    op.get("delivery").and_then(Value::as_str),
                    Some("applied" | "unknown")
                )
        })
}

/// Returns `true` when `:meta` shows the session is actively running, initializing, waiting on a
/// permission prompt, or owes dispatch for another unretired turn (`processingUserMsgId`,
/// `latestUserMsgId`, or an active daemon-owned `steerTurnStatuses` `"pending"` entry).
///
/// Consults `entry_slices` (ordered authoritative-first: `[&roost_entries, doc_history]` on
/// Roost, `[post_sync_history]` on Loro) so turns already terminal in history (`handled`,
/// `canceled`/`cancelled`, `failed`, `delivery_unknown`, applied steer, or completed linked
/// assistant) do not falsely mark an idle session busy (e.g. after Branch (b) steer completion or
/// Operation Inbox pre-start cancel), while unfound/unsynced turns remain conservatively busy.
pub(crate) fn meta_indicates_session_busy(
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
    entry_slices: &[&[Value]],
) -> bool {
    let processing_id = trimmed_str(meta_fields.get("processingUserMsgId"))
        .or_else(|| trimmed_str(meta_fields.get("processingOwnedInputId")));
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
                | "preparing"
                | "settling"
        )
    ) && processing_id.as_deref() != Some(turn_id)
    {
        return true;
    }
    if let Some(proc_id) = processing_id
        && proc_id != turn_id
        && !meta_turn_is_retired(meta_fields, entry_slices, &proc_id)
    {
        return true;
    }
    if let Some(latest) = trimmed_str(meta_fields.get("latestUserMsgId"))
        && latest != turn_id
        && !meta_turn_is_retired(meta_fields, entry_slices, &latest)
    {
        return true;
    }
    if let Some(queued_id) = meta_fields
        .get("queueActivation")
        .and_then(|v| trimmed_str(v.get("inputId")))
        && queued_id != turn_id
        && !meta_turn_is_retired(meta_fields, entry_slices, &queued_id)
    {
        return true;
    }
    if let Some(steers) = meta_fields
        .get("steerTurnStatuses")
        .and_then(Value::as_object)
        && steers.iter().any(|(id, status)| {
            let trimmed = id.trim();
            !trimmed.is_empty()
                && trimmed != turn_id
                && status.as_str() == Some("pending")
                && !meta_turn_is_retired(meta_fields, entry_slices, trimmed)
                && !meta_steer_is_suppressed_by_ledger(meta_fields, trimmed)
        })
    {
        return true;
    }
    false
}

/// Returns `true` when a non-guide Roost `sendTurn` must queue behind existing work in `:s:<sid>` `mq`.
pub(crate) async fn should_queue_roost_send_turn(
    doc: &DocHandle,
    mode: ReadMode,
    meta_fields: &BTreeMap<String, Value>,
    turn_id: &str,
    explicit_queue: bool,
    effective_roost: &[RawRoostTurn],
    roost_opts: &RoostProjectionOptions,
) -> PortResult<bool> {
    if explicit_queue {
        return Ok(true);
    }
    let (_, current_doc) = read_session_doc_root(doc, mode).await?;
    let doc_history = current_doc
        .get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let roost_entries = reconstruct_roost_entries_with_options(effective_roost, roost_opts);
    if meta_indicates_session_busy(meta_fields, turn_id, &[&roost_entries, doc_history]) {
        return Ok(true);
    }
    let queue_had_items_ahead = current_doc
        .get("mq")
        .and_then(Value::as_array)
        .is_some_and(|mq| {
            mq.iter()
                .enumerate()
                .any(|(i, item)| !mq_item_matches_id(item, i, turn_id))
        });
    let doc_had_pending = entries_have_in_flight(doc_history, Some(turn_id));
    let paused_queue = current_doc
        .get("meta")
        .and_then(|m| m.get("queuePaused"))
        .and_then(Value::as_bool)
        == Some(true);
    let roost_busy = entries_have_in_flight(&roost_entries, Some(turn_id));
    Ok(queue_had_items_ahead || doc_had_pending || paused_queue || roost_busy)
}

pub(crate) fn build_roost_dispatch_turn_params(
    session_id: &str,
    user_turn_id: &str,
    user_id: &str,
    timestamp: &str,
    input_config: &Value,
    background_task_id: Option<&str>,
) -> Value {
    let mut params = json!({
        "sessionId": session_id,
        "userTurnId": user_turn_id,
        "userId": user_id,
        "timestamp": timestamp,
        "inputConfig": input_config,
    });
    let is_human = background_task_id.is_none()
        && input_config
            .get("_lodyAutomation")
            .is_none_or(Value::is_null);
    if is_human && let Some(obj) = params.as_object_mut() {
        obj.insert("inputOrigin".to_string(), json!("human"));
    }
    params
}

/// Executes a direct (non-queued) Roost `sendTurn` write into `{ws}:sh:{sid}` (`REQ-WRITE-08`).
///
/// Ordering invariant:
/// 1. Seal turn into local `{ws}:sh:{sid}` + persist `humanInputReceipts` in `:s:<sid>`,
///    record `UnconfirmedUpload` in `lody_mc_supp_v1`, and mark `uncertain_input`.
/// 2. Sync `[roost_room, doc_room]` FIRST (`include_meta = false`).
/// 3. Publish `:meta` `latestUserMsgId` ONLY after `RoostUploadOutcome::Confirmed`, then confirm
///    `:meta` upload before clearing `uncertain_input` and waking `session/dispatch-turn`.
/// 4. Once locally sealed in SQLite outbox, never claim `NotSent` — return `Unknown` on both
///    403/Terminal (`last_error_403 = true`) and `OfflineOrTimeout`.
pub(crate) async fn send_roost_direct_turn(
    ctx: RoostSendTurnContext<'_>,
) -> PortResult<SendTurnResult> {
    send_bound_roost_turn_inner(ctx, None, None).await
}

pub(crate) async fn send_roost_direct_turn_interrupting(
    ctx: RoostSendTurnContext<'_>,
    interrupt_turn_id: &str,
) -> PortResult<SendTurnResult> {
    send_bound_roost_turn_inner(ctx, None, Some(interrupt_turn_id)).await
}

/// The history observation is required until the batch starts. The batch
/// may itself retire that observation before its receipt is persisted.
pub(crate) struct EncryptedSubmission<'a> {
    pub target: &'a EncryptedTurnTarget<'a>,
    pub writer: &'a str,
    pub observed: &'a (dyn Fn() -> bool + Sync),
    pub started: &'a mut bool,
}

/// A bound desktop command must remain on its authenticated encrypted
/// target through activation. Once the local batch starts even a transport
/// error is ambiguous. Only the original sealed turn may resolve it.
pub(crate) async fn send_bound_roost_turn(
    ctx: RoostSendTurnContext<'_>,
    encrypted_input: Option<EncryptedSubmission<'_>>,
) -> PortResult<SendTurnResult> {
    send_bound_roost_turn_inner(ctx, encrypted_input, None).await
}

async fn send_bound_roost_turn_inner(
    ctx: RoostSendTurnContext<'_>,
    encrypted_input: Option<EncryptedSubmission<'_>>,
    interrupt_turn_id: Option<&str>,
) -> PortResult<SendTurnResult> {
    let (owner_b64, owner_hex) = load_roost_writer_identity(ctx.runtime).await?;
    let normalized_cfg =
        normalize_roost_input_config(ctx.input_config, ctx.composed_text, ctx.meta_fields);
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
    let roost = ctx.ns.roost(session_roost_id(ctx.ws, ctx.sid));
    let parents = latest_sealed_parent(&roost).await;
    let target = encrypted_input.as_ref().map(|input| input.target);
    if let Some(input) = encrypted_input {
        let target = input.target;
        if ctx.e2ee_intent.is_none_or(str::is_empty) || normalized_cfg != *ctx.input_config {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_intent_missing",
            ));
        }
        target.require_current(&ctx)?;
        target.verify(ctx.runtime.e2ee_engine().as_ref()).await?;
        super::roost_access::pregate_workspace_write(ctx.runtime, ctx.ws).await?;
        let (_, fields) = load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await?;
        if fields != *ctx.meta_fields || owner_hex != input.writer || !(input.observed)() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "cloud_input_changed",
            ));
        }
        target.require_current(&ctx)?;
        *input.started = true;
    }
    let write_res = atomic_write_and_seal_roost_turn_with_parents(
        ctx.ns, ctx.ws, ctx.sid, &owner_b64, &key_b64, &envelope, parents,
    )
    .await?;

    // Immediately fence the sealed turn as uncertain before any secondary write so a post-seal
    // failure can never leak `NotSent` on retry (`INV-4`, `REQ-WRITE-08`).
    ctx.session_coord
        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());
    if let Some(target) = target {
        target.require_current(&ctx)?;
    }
    let remote_configured = ctx.session_coord.is_remote_configured();
    let encrypted = target.is_some()
        || matches!(
            ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
            WorkspaceSecurityMode::Encrypted { .. }
        );
    let upload_tracker = RoostPendingUploadTracker::begin(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        ctx.session_coord,
        &write_res,
        "user_turn",
        &ctx.turn_id,
        ctx.now_ms,
        remote_configured,
    )
    .await?;
    // Persist `humanInputReceipts` strictly against local SQLite after seal (zero extra post-seal
    // network pull); finalize tracker and return `Unknown` cleanly on CAS error.
    if let Some(target) = target {
        target.require_current(&ctx)?;
    }
    let receipt_doc = match persist_roost_control_receipt(
        ctx.doc,
        ReadMode::LocalOnly,
        &ctx.turn_id,
        ctx.user_id,
        None,
    )
    .await
    {
        Ok(doc_val) => doc_val,
        Err(err) => {
            let outcome = RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(err.message.clone()),
            };
            drop(upload_tracker.finish(ctx.runtime, ctx.ws, &outcome).await);
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            return Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(err.message),
            });
        }
    };
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, receipt_doc);

    let target_rooms = session_roost_and_doc_rooms(ctx.ws, ctx.sid);
    let upload = confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &target_rooms,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    upload_tracker.finish(ctx.runtime, ctx.ws, &upload).await?;

    if let Some(reason) = upload.failure_reason(None) {
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason,
        });
    }

    // Defense-in-depth TOCTOU replay guard: if `CreateOnce` replayed an existing primary, pull
    // `:meta`, re-inspect `{ws}:sh:{sid}`, check terminal/settled/assistant-reply, and use the
    // post-sync authoritative `fresh_primary_id` for monotonic `:meta` CAS.
    let target_primary_turn_id = if write_res.replayed {
        match Box::pin(super::send_replay::evaluate_post_sync_roost_direct_replay(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            ctx.session_coord,
            &ctx.turn_id,
            encrypted,
            remote_configured,
            Some(owner_hex.as_str()),
        ))
        .await?
        {
            Ok(fresh_primary_id) => Some(fresh_primary_id),
            Err(early) => return Ok(early),
        }
    } else {
        write_res.turn_id_hex.clone()
    };

    if let Some(target) = target {
        target.verify(ctx.runtime.e2ee_engine().as_ref()).await?;
        target.require_current(&ctx)?;
    }
    Box::pin(publish_roost_latest_user_msg_cas(
        ctx.runtime,
        ctx.ws,
        ctx.ns,
        ctx.sid,
        &ctx.turn_id,
        target_primary_turn_id.as_deref(),
        ctx.now_ms,
        remote_configured,
        encrypted,
        Some(owner_hex.as_str()),
    ))
    .await?;
    let meta_upload = confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &[RoomKey::meta()],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    if let Some(reason) = meta_upload.failure_reason(None) {
        drop(ctx.catalog_coord.flush_after_mutation().await);
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason,
        });
    }
    ctx.session_coord
        .clear_uncertain_input(ctx.sid, &ctx.turn_id);
    if let Some(expected_turn_id) = interrupt_turn_id
        && !ctx.target_machine_id.is_empty()
        && let Ok(cancel_id) = crate::util::random_uuid_v4()
    {
        drop(
            best_effort_feature_rpc(
                ctx.runtime,
                ctx.ws,
                ctx.target_machine_id,
                "session/cancel",
                json!({
                    "sessionId": ctx.sid.0,
                    "turnId": expected_turn_id,
                    "cancelId": cancel_id,
                    "pauseInbox": false,
                }),
            )
            .await,
        );
    }
    let mut rpc_accepted = Some(false);
    let activation = if let Some(target) = target {
        target.require_current(&ctx)?;
        match ctx.runtime.host_bridge_ref().remote_machine_rpc() {
            Some(rpc) => rpc
                .send_encrypted_turn(
                    target,
                    EncryptedTurnAction::Dispatch {
                        id: &ctx.turn_id,
                        timestamp: ctx.iso,
                        config: &normalized_cfg,
                    },
                )
                .await?
                .map(|reply| reply.result),
            None => return Err(PortError::capability_unavailable("encrypted_turn")),
        }
    } else if ctx.target_machine_id.is_empty() {
        None
    } else {
        let dispatch_started = std::time::Instant::now();
        let rpc_res = best_effort_feature_rpc(
            ctx.runtime,
            ctx.ws,
            ctx.target_machine_id,
            "session/dispatch-turn",
            build_roost_dispatch_turn_params(
                &ctx.sid.0,
                &ctx.turn_id,
                ctx.user_id,
                ctx.iso,
                &normalized_cfg,
                ctx.background_task_id.as_deref(),
            ),
        )
        .await;
        let accepted = rpc_res
            .as_ref()
            .ok()
            .and_then(|reply| reply.get("accepted").and_then(Value::as_bool))
            == Some(true);
        let error_kind = rpc_res.as_ref().err().map(|err| format!("{:?}", err.kind));
        lody_telemetry::tracing::debug!(
            target: "lody_diagnostics::pipeline",
            stage = "dispatch_rpc",
            session_id = %ctx.sid.0,
            input_id = %ctx.turn_id,
            target_machine_id = %ctx.target_machine_id,
            accepted,
            error_kind = error_kind.as_deref().unwrap_or(""),
            elapsed_ms = dispatch_started.elapsed().as_millis() as u64,
            "pipeline stage"
        );
        rpc_res.ok()
    };
    if let Some(reply) = activation {
        let accepted = reply.get("accepted").and_then(Value::as_bool) == Some(true);
        if accepted {
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
        }
        rpc_accepted = Some(accepted);
    }
    ctx.catalog_coord
        .flush_session_after_mutation(ctx.sid)
        .await?;
    drop(
        ctx.session_coord
            .refresh_session(ctx.sid, false, true)
            .await,
    );
    Ok(SendTurnResult::Accepted {
        id: ctx.turn_id,
        rpc_accepted,
    })
}

/// Replays an existing pending/seen Roost primary user turn WITHOUT re-sealing via owner-scoped
/// `CreateOnce` (preventing duplicate physical primary turns across devices or post-logout writer
/// seed rotation, which would cause encrypted split-brain and orphan daemon `state:*` patches).
pub(crate) async fn replay_existing_roost_direct_turn(
    ctx: RoostSendTurnContext<'_>,
) -> PortResult<SendTurnResult> {
    let remote_configured = ctx.session_coord.is_remote_configured();
    let encrypted = matches!(
        ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let normalized_cfg =
        normalize_roost_input_config(ctx.input_config, ctx.composed_text, ctx.meta_fields);
    ctx.session_coord
        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());

    // Always invoke `confirm_room_upload_bounded` with the workspace's true `remote_configured`
    // so `INV-7` (`Degraded` / `OfflineLocalOnly` / `Stopped` / `ReceiveHalted`) fails closed,
    // wrapped in `RoostPendingUploadTracker` so any FIFO-drained prior suppressed turn in
    // `lody_mc_supp_v1` is cleared on `Confirmed` (`REQ-WRITE-14`).
    let drain_marker = AtomicRoostWriteResult {
        turn_id_hex: None,
        sealed_hash: None,
        replayed: true,
    };
    let upload_tracker = RoostPendingUploadTracker::begin(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        ctx.session_coord,
        &drain_marker,
        "replay_drain",
        &ctx.turn_id,
        ctx.now_ms,
        remote_configured,
    )
    .await?;
    let target_rooms = session_roost_and_doc_rooms(ctx.ws, ctx.sid);
    let upload = confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &target_rooms,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    upload_tracker.finish(ctx.runtime, ctx.ws, &upload).await?;
    if let Some(reason) = upload.failure_reason(None) {
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason,
        });
    }

    let local_owner_hex = ctx
        .session_coord
        .roost_projection_options_for(ctx.sid)
        .local_owner_hex;
    // Pull `:meta` and re-inspect `{ws}:sh:{sid}` after `sync_rooms` so any pulled remote
    // transition (`isArchived`, soft-delete, `canceled`, `failed`, `delivery_unknown`,
    // `superseded`, `handled`, `processing`, or authoritative assistant reply) blocks receipt
    // writes, `:meta.latestUserMsgId` mutation, and `session/dispatch-turn`.
    let fresh_primary_id =
        match Box::pin(super::send_replay::evaluate_post_sync_roost_direct_replay(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            ctx.session_coord,
            &ctx.turn_id,
            encrypted,
            remote_configured,
            local_owner_hex.as_deref(),
        ))
        .await?
        {
            Ok(primary_id) => primary_id,
            Err(early) => return Ok(early),
        };

    let receipt_doc = persist_roost_control_receipt(
        ctx.doc,
        ReadMode::LocalOnly,
        &ctx.turn_id,
        ctx.user_id,
        None,
    )
    .await?;
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, receipt_doc);

    Box::pin(publish_roost_latest_user_msg_cas(
        ctx.runtime,
        ctx.ws,
        ctx.ns,
        ctx.sid,
        &ctx.turn_id,
        Some(fresh_primary_id.as_str()),
        ctx.now_ms,
        remote_configured,
        encrypted,
        local_owner_hex.as_deref(),
    ))
    .await?;
    let meta_upload = confirm_room_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &[RoomKey::doc(session_doc_id(ctx.sid)), RoomKey::meta()],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    if let Some(reason) = meta_upload.failure_reason(None) {
        drop(ctx.catalog_coord.flush_after_mutation().await);
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason,
        });
    }
    ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
    ctx.session_coord
        .clear_uncertain_input(ctx.sid, &ctx.turn_id);
    let mut rpc_accepted = Some(false);
    if !ctx.target_machine_id.is_empty()
        && let Ok(reply) = best_effort_feature_rpc(
            ctx.runtime,
            ctx.ws,
            ctx.target_machine_id,
            "session/dispatch-turn",
            build_roost_dispatch_turn_params(
                &ctx.sid.0,
                &ctx.turn_id,
                ctx.user_id,
                ctx.iso,
                &normalized_cfg,
                ctx.background_task_id.as_deref(),
            ),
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
    ctx.catalog_coord.flush_after_mutation().await?;
    drop(
        ctx.session_coord
            .refresh_session(ctx.sid, false, true)
            .await,
    );
    Ok(SendTurnResult::Accepted {
        id: ctx.turn_id,
        rpc_accepted,
    })
}

/// Outcome of sealing and confirming the initial Roost turn during `createSession` (`REQ-WRITE-11`).
pub(crate) enum RoostInitialTurnWriteOutcome {
    Confirmed { normalized_cfg: Value },
    Unconfirmed,
}

/// Persists `humanInputReceipts`, atomically writes & seals the initial Roost `primary` turn,
/// tracks `UnconfirmedUpload` in `lody_mc_supp_v1`, and confirms upload of `[roost_room, doc_room]`
/// BEFORE `:meta` (`latestUserMsgId`) is published (`REQ-WRITE-11`).
///
/// - `Ok(Confirmed { normalized_cfg })`: remote upload confirmed; caller publishes `:meta`
///   with `latestUserMsgId` and invokes `dispatch_roost_initial_turn_rpc`.
/// - `Ok(Unconfirmed)`: post-seal upload was blocked (403/Terminal -> `last_error_403 = true`)
///   or timed out/offline -> caller skips `:meta` and returns `CreateSessionResult::Unknown`.
/// - `Err(...)`: pre-seal error (zero Roost turns written).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_and_sync_roost_initial_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    session_coord: &WorkspaceSessionCoordinator,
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
) -> PortResult<RoostInitialTurnWriteOutcome> {
    let normalized_cfg = normalize_roost_input_config(raw_input_config, composed_text, meta_kv);
    let intent_opt = resolve_roost_e2ee_intent(
        runtime,
        ws,
        machine_id,
        sid,
        turn_id,
        raw_input_config,
        &normalized_cfg,
        existing_intent,
    )
    .await?;
    let (owner_b64, _owner_hex) = load_roost_writer_identity(runtime).await?;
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
    let write_res =
        atomic_write_and_seal_roost_turn(ns, ws, sid, &owner_b64, &key_b64, &envelope).await?;

    session_coord.mark_uncertain_input(sid, turn_id.to_string());
    let Ok(upload_tracker) = RoostPendingUploadTracker::begin(
        runtime,
        ns,
        ws,
        sid,
        session_coord,
        &write_res,
        "initial_turn",
        turn_id,
        now_ms,
        remote_configured,
    )
    .await
    else {
        return Ok(RoostInitialTurnWriteOutcome::Unconfirmed);
    };
    if let Err(err) =
        persist_roost_control_receipt(doc, ReadMode::LocalOnly, turn_id, user_id, None).await
    {
        let outcome = RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(err.message),
        };
        drop(upload_tracker.finish(runtime, ws, &outcome).await);
        return Ok(RoostInitialTurnWriteOutcome::Unconfirmed);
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
    if upload_tracker.finish(runtime, ws, &upload).await.is_err() {
        return Ok(RoostInitialTurnWriteOutcome::Unconfirmed);
    }

    match upload {
        RoostUploadOutcome::Confirmed => {
            Ok(RoostInitialTurnWriteOutcome::Confirmed { normalized_cfg })
        }
        RoostUploadOutcome::OfflineOrTimeout { .. }
        | RoostUploadOutcome::Terminal { .. }
        | RoostUploadOutcome::WriteBlocked { .. } => Ok(RoostInitialTurnWriteOutcome::Unconfirmed),
    }
}

/// Confirms remote `:meta` upload and dispatches the fast-path `session/dispatch-turn` wake RPC
/// after `:meta` is published for an uploaded `createSession` initial turn.
///
/// Returns `(meta_upload_outcome, rpc_accepted)` so the caller can mark RPC delivery once the
/// newly created session is opened in `session_coord`.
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
    let upload_started = std::time::Instant::now();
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
    lody_telemetry::tracing::debug!(
        target: "lody_diagnostics::pipeline",
        stage = "sync_meta_upload",
        session_id = %sid.0,
        input_id = %turn_id,
        outcome = ?meta_upload,
        elapsed_ms = upload_started.elapsed().as_millis() as u64,
        "pipeline stage"
    );
    if meta_upload != RoostUploadOutcome::Confirmed {
        return (meta_upload, false);
    }
    let mut accepted = false;
    if !machine_id.is_empty() {
        let dispatch_started = std::time::Instant::now();
        let rpc_res = best_effort_feature_rpc(
            runtime,
            ws,
            machine_id,
            "session/dispatch-turn",
            build_roost_dispatch_turn_params(&sid.0, turn_id, user_id, iso, input_config, None),
        )
        .await;
        let error_kind = rpc_res.as_ref().err().map(|err| format!("{:?}", err.kind));
        if let Ok(reply) = rpc_res
            && reply.get("accepted").and_then(Value::as_bool) == Some(true)
        {
            accepted = true;
            session_coord.mark_rpc_delivered(sid, turn_id.to_string());
        }
        lody_telemetry::tracing::debug!(
            target: "lody_diagnostics::pipeline",
            stage = "dispatch_rpc",
            session_id = %sid.0,
            input_id = %turn_id,
            target_machine_id = %machine_id,
            accepted,
            error_kind = error_kind.as_deref().unwrap_or(""),
            elapsed_ms = dispatch_started.elapsed().as_millis() as u64,
            "pipeline stage"
        );
    }
    (RoostUploadOutcome::Confirmed, accepted)
}

#[cfg(test)]
#[path = "roost_write_tests.rs"]
mod tests;
