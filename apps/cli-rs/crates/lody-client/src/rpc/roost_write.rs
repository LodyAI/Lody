//! Centralized atomic Roost stream write helpers (`lodyHistory` v1).
//!
//! Enforces Invariants 1, 2, 3, and 7 across all Roost client write paths:
//! - Deterministic `key_b64 = base64(json!([kind, business_id, segment_id]))`
//! - Single-batch atomic `CreateOnce` + `SealOnce { expected_next_seq: 1 }` with
//!   `lody_client_once_receipts` / `lody_client_once_turns` idempotency receipts so
//!   retries never fail with `Stale` and crashes never leave unsealed orphan turns
//! - Causal `parents` chained from the newest locally sealed turn when present
//! - Bounded remote upload ACK (`sync_roost_upload_bounded`) with 3-way `blocked_rooms`
//!   classification and one-shot 5s E2EE key catchup.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_mobile_projection::{
    ManageMessageQueueResult, ManageMessageQueueResultState, RawRoostTurn, RoostProjectionOptions,
    SendTurnResult, mq_item_matches_id, mq_item_turn_id, reconstruct_roost_entries_with_options,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    BlockedDirection, RemoteHealthState, RepoError, RoomKey, RoomKind, RoostBatchWrite,
    RoostErrorKind, RoostIndexEntry, RoostIndexKey, RoostIndexPut, RoostParentRef, RoostQuery,
    WireValue,
};
use loro_repo_client::{
    ClientError, DocHandle, Namespace, ReadMode, RoostHandle, RoostWriteBatchOpts,
};
use serde_json::{Map, Value, json};

use super::steer::{build_human_author, history_items_from_input_config, push_map_entry_set_op};
use super::turns::{history_entry_in_flight, publish_send_meta_cas, sign_member_turn};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, best_effort_feature_rpc, derive_owner_hex_from_seed,
    now_iso, read_session_doc_root, require_user_id, trimmed_str,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::e2ee_runtime::{ROOST_WRITER_SEED, turn_execution_content};
use crate::error::{is_streams_http_403_client_err, map_client_err};
use crate::rooms::{DEFAULT_REMOTE_ID, json_from_wire_value, session_doc_id, session_roost_id};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_roost::{
    ROOST_E2EE_CATCHUP_TIMEOUT_MS, RoostBlockedSyncDecision, classify_blocked_sync_decision,
    terminal_e2ee_sync_state,
};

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
    if !matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    ) {
        return Ok(None);
    }
    if let Some(existing) = existing_intent
        && let (Ok(raw_canon), Ok(norm_canon)) = (
            turn_execution_content(raw_input_config),
            turn_execution_content(normalized_input_config),
        )
        && raw_canon == norm_canon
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
    encrypted: bool,
    local_owner_hex: Option<String>,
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
            encrypted,
            local_owner_hex,
            &empty_set,
            &empty_set,
        )
        .await?;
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
    doc: &DocHandle,
    mode: ReadMode,
    turn_id: &str,
    user_id: &str,
    steer_target_id: Option<&str>,
) -> PortResult<Value> {
    let steer_target = steer_target_id.map(str::trim).filter(|s| !s.is_empty());
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let has_receipt = root_val
            .get("humanInputReceipts")
            .and_then(|m| m.get(turn_id))
            .is_some();
        let has_link = steer_target.is_none()
            || root_val
                .get("lodySteerLinks")
                .and_then(|m| m.get(turn_id))
                .is_some();

        let mut ops = Vec::new();
        if !has_receipt {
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

/// CAS-removes a queued item matching `item_id` from `:s:<sid>` `mq`, optionally clearing
/// `meta.queuePaused` when promoting a queued item for immediate Roost execution.
pub(crate) async fn remove_mq_item_doc_cas(
    doc: &DocHandle,
    mode: ReadMode,
    item_id: &str,
    unpause_queue: bool,
) -> PortResult<Value> {
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, root_val) = read_session_doc_root(doc, mode).await?;
        let mut ops = Vec::new();
        if let Some(mq) = root_val.get("mq").and_then(Value::as_array)
            && let Some(idx) = mq
                .iter()
                .enumerate()
                .find_map(|(i, item)| mq_item_matches_id(item, i, item_id).then_some(i))
        {
            ops.push(json!({
                "op": "arr_splice",
                "path": ["mq"],
                "at": idx,
                "del": 1,
                "items": [],
            }));
        }
        if unpause_queue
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

fn is_hex_bytes(s: &str, expected_bytes: usize) -> bool {
    s.len() == expected_bytes * 2 && s.bytes().all(|b| b.is_ascii_hexdigit())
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
    pub replayed: bool,
}

async fn read_recorded_once_turn_id(roost: &RoostHandle, key_b64: &str) -> Option<String> {
    let wire = roost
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
        .ok()?;
    let json_val = json_from_wire_value(WireValue(wire)).ok()?;
    let root = json_val.get("data").unwrap_or(&json_val);
    let first = root
        .get("values_b64")
        .or_else(|| root.get("values"))
        .and_then(Value::as_array)?
        .first()?;
    let val_b64 = first
        .as_str()
        .or_else(|| first.get("value_b64").and_then(Value::as_str))?;
    let bytes = STANDARD.decode(val_b64).ok()?;
    (bytes.len() == 16).then(|| hex::encode(bytes))
}

/// Atomically creates and seals one Roost turn in a single `write_batch` transaction
/// (`CreateOnce` + `SealOnce { expected_next_seq: 1 }`) with an idempotency receipt so
/// crashes can never leave an unsealed orphan turn and duplicate retries are idempotent no-ops.
pub(crate) async fn atomic_write_and_seal_roost_turn(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    writer_seed_b64: &str,
    key_b64: &str,
    envelope: &Value,
) -> PortResult<AtomicRoostWriteResult> {
    let content_json = serde_json::to_string(envelope).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("encode roost envelope: {err}"),
        )
    })?;
    let roost = ns.roost(session_roost_id(ws, sid));
    let parents = latest_sealed_parent(&roost).await;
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
                Ok(AtomicRoostWriteResult {
                    turn_id_hex: Some(first.turn_id_hex.clone()),
                    replayed: false,
                })
            } else {
                let recorded = read_recorded_once_turn_id(&roost, key_b64).await;
                Ok(AtomicRoostWriteResult {
                    turn_id_hex: recorded,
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
                replayed: true,
            })
        }
        Err(err) => Err(map_client_err(err)),
    }
}

/// Result of a bounded Roost cloud upload synchronization check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RoostUploadOutcome {
    /// Remote confirmed upload (or no remote is configured in local-only mode).
    Confirmed,
    /// Local Roost write is durable in outbox, but remote upload timed out or is offline/transient.
    OfflineOrTimeout { reason: Option<String> },
    /// Remote explicitly refused writes (403/401/read-only/invalid-frame).
    WriteBlocked {
        reason: String,
        http_status: Option<u16>,
    },
    /// Terminal E2EE custody failure (`e2ee_upgrade_required`, `e2ee_device_revoked`,
    /// `e2ee_workspace_locked`).
    Terminal { reason: String },
}

fn outcome_from_blocked_decision(
    decision: RoostBlockedSyncDecision,
    remote_paused: bool,
    last_error: Option<&str>,
) -> RoostUploadOutcome {
    match decision {
        RoostBlockedSyncDecision::UnrelatedRoomsOnly => {
            if remote_paused {
                RoostUploadOutcome::OfflineOrTimeout {
                    reason: last_error
                        .map(ToOwned::to_owned)
                        .or_else(|| Some("roost_outbox_pending".to_string())),
                }
            } else {
                RoostUploadOutcome::Confirmed
            }
        }
        RoostBlockedSyncDecision::Terminal { reason, sync_state } => {
            if matches!(
                reason.as_str(),
                "e2ee_upgrade_required" | "e2ee_device_revoked" | "e2ee_workspace_locked"
            ) {
                RoostUploadOutcome::Terminal { reason }
            } else {
                RoostUploadOutcome::WriteBlocked {
                    reason,
                    http_status: sync_state.http_status,
                }
            }
        }
        RoostBlockedSyncDecision::TransientRetrying { reason, .. } => {
            RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(reason),
            }
        }
        RoostBlockedSyncDecision::ReadAllowedWriteBlocked { reason, .. } => {
            RoostUploadOutcome::WriteBlocked {
                reason,
                http_status: Some(403),
            }
        }
    }
}

/// Runs a bounded `ns.sync_rooms` push for `{ws}:sh:{sid}` and `:s:<sid>` (plus `:meta` only when
/// `include_meta == true`), classifying `blocked_rooms` / `ReceiveHalted` / transport errors
/// while isolating unrelated blocked rooms in the same workspace (cross-session containment).
pub(crate) async fn sync_roost_upload_bounded(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    remote_configured: bool,
    timeout_ms: u64,
    include_meta: bool,
) -> RoostUploadOutcome {
    if !remote_configured {
        return RoostUploadOutcome::Confirmed;
    }
    if runtime.read_only_offline() {
        return RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("offline".to_string()),
        };
    }

    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let read_only_role =
        runtime.role_policy_for(ws) == crate::port::WorkspaceRolePolicy::ReadOnlyRole;
    let mut e2ee_state =
        match super::roost_access::resolve_e2ee_custody_state(runtime.e2ee_engine().as_ref(), ws)
            .await
        {
            super::roost_access::CustodyVerdict::Plaintext => None,
            super::roost_access::CustodyVerdict::Active(state) => Some(state),
            super::roost_access::CustodyVerdict::Terminal { reason, .. } => {
                return RoostUploadOutcome::Terminal { reason };
            }
        };

    let rooms = || {
        let mut list = vec![
            RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid)),
            RoomKey::doc(session_doc_id(sid)),
        ];
        if include_meta {
            list.push(RoomKey::meta());
        }
        list
    };

    let sync_res = tokio::time::timeout(
        Duration::from_millis(timeout_ms.max(1)),
        ns.sync_rooms(rooms(), Some(DEFAULT_REMOTE_ID), false),
    )
    .await;

    match sync_res {
        Err(_elapsed) => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some("roost_upload_timeout".to_string()),
        },
        Ok(Ok(report)) if report.blocked_rooms == 0 => {
            verify_remote_outbox_drained(
                ns,
                ws,
                sid,
                e2ee_state.as_ref(),
                read_only_role,
                include_meta,
            )
            .await
        }
        Ok(Ok(report)) => {
            let statuses = ns
                .remote_status(Some(DEFAULT_REMOTE_ID))
                .await
                .unwrap_or_default();
            let ws_status = statuses
                .iter()
                .find(|s| s.namespace == ws.0 && s.remote_id == DEFAULT_REMOTE_ID)
                .or_else(|| statuses.iter().find(|s| s.namespace == ws.0));
            let remote_paused = ws_status.is_some_and(|s| s.paused);
            let last_err = ws_status.and_then(|s| s.last_error.as_deref());
            let decision = classify_blocked_sync_decision(
                ws,
                sid,
                &statuses,
                e2ee_state.as_ref(),
                read_only_role,
                report.blocked_rooms,
                encrypted,
                include_meta,
            );
            match decision {
                RoostBlockedSyncDecision::TransientRetrying {
                    should_refresh_e2ee: true,
                    ..
                } if encrypted => {
                    drop(
                        tokio::time::timeout(
                            Duration::from_millis(ROOST_E2EE_CATCHUP_TIMEOUT_MS),
                            runtime
                                .e2ee_engine()
                                .execute_s5_rpc("e2eeRefresh", json!({ "workspaceId": ws.0 })),
                        )
                        .await,
                    );
                    e2ee_state = match super::roost_access::resolve_e2ee_custody_state(
                        runtime.e2ee_engine().as_ref(),
                        ws,
                    )
                    .await
                    {
                        super::roost_access::CustodyVerdict::Plaintext => None,
                        super::roost_access::CustodyVerdict::Active(state) => Some(state),
                        super::roost_access::CustodyVerdict::Terminal { reason, .. } => {
                            return RoostUploadOutcome::Terminal { reason };
                        }
                    };
                    match tokio::time::timeout(
                        Duration::from_millis(timeout_ms.max(1)),
                        ns.sync_rooms(rooms(), Some(DEFAULT_REMOTE_ID), false),
                    )
                    .await
                    {
                        Err(_) => RoostUploadOutcome::OfflineOrTimeout {
                            reason: Some("roost_upload_timeout".to_string()),
                        },
                        Ok(Ok(retry_report)) if retry_report.blocked_rooms == 0 => {
                            verify_remote_outbox_drained(
                                ns,
                                ws,
                                sid,
                                e2ee_state.as_ref(),
                                read_only_role,
                                include_meta,
                            )
                            .await
                        }
                        Ok(Ok(retry_report)) => {
                            let retry_statuses = ns
                                .remote_status(Some(DEFAULT_REMOTE_ID))
                                .await
                                .unwrap_or_default();
                            let retry_ws = retry_statuses
                                .iter()
                                .find(|s| s.namespace == ws.0 && s.remote_id == DEFAULT_REMOTE_ID)
                                .or_else(|| retry_statuses.iter().find(|s| s.namespace == ws.0));
                            outcome_from_blocked_decision(
                                classify_blocked_sync_decision(
                                    ws,
                                    sid,
                                    &retry_statuses,
                                    e2ee_state.as_ref(),
                                    read_only_role,
                                    retry_report.blocked_rooms,
                                    false,
                                    include_meta,
                                ),
                                retry_ws.is_some_and(|s| s.paused),
                                retry_ws.and_then(|s| s.last_error.as_deref()),
                            )
                        }
                        Ok(Err(ClientError::Rpc(RepoError::ReceiveHalted { .. }))) => {
                            let reason = terminal_e2ee_sync_state(e2ee_state.as_ref())
                                .map(|(r, _, _)| r)
                                .unwrap_or_else(|| "e2ee_upgrade_required".to_string());
                            RoostUploadOutcome::Terminal { reason }
                        }
                        Ok(Err(raw)) => {
                            classify_sync_client_error(
                                ns,
                                ws,
                                sid,
                                e2ee_state.as_ref(),
                                read_only_role,
                                include_meta,
                                raw,
                            )
                            .await
                        }
                    }
                }
                other => outcome_from_blocked_decision(other, remote_paused, last_err),
            }
        }
        Ok(Err(ClientError::Rpc(RepoError::ReceiveHalted { .. }))) => {
            let reason = match super::roost_access::resolve_e2ee_custody_state(
                runtime.e2ee_engine().as_ref(),
                ws,
            )
            .await
            {
                super::roost_access::CustodyVerdict::Terminal { reason, .. } => reason,
                _ => "e2ee_upgrade_required".to_string(),
            };
            RoostUploadOutcome::Terminal { reason }
        }
        Ok(Err(raw)) => {
            classify_sync_client_error(
                ns,
                ws,
                sid,
                e2ee_state.as_ref(),
                read_only_role,
                include_meta,
                raw,
            )
            .await
        }
    }
}

async fn classify_sync_client_error(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    e2ee_state: Option<&crate::e2ee::E2eeStateV2>,
    read_only_role: bool,
    include_meta: bool,
    raw: ClientError,
) -> RoostUploadOutcome {
    if let Some((reason, _, _)) = terminal_e2ee_sync_state(e2ee_state) {
        return RoostUploadOutcome::Terminal { reason };
    }
    let is_http_403 = is_streams_http_403_client_err(&raw);
    let mapped = map_client_err(raw);
    if is_http_403 {
        let reason = if read_only_role {
            "workspace_read_only".to_string()
        } else {
            mapped.message
        };
        return RoostUploadOutcome::WriteBlocked {
            reason,
            http_status: Some(403),
        };
    }
    if let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await
        && let Some(status) = statuses
            .iter()
            .find(|s| s.namespace == ws.0 && s.remote_id == DEFAULT_REMOTE_ID)
            .or_else(|| statuses.iter().find(|s| s.namespace == ws.0))
    {
        if status.health == RemoteHealthState::WriteDenied {
            let reason = if read_only_role {
                "workspace_read_only".to_string()
            } else {
                status
                    .last_error
                    .clone()
                    .unwrap_or_else(|| mapped.message.clone())
            };
            return RoostUploadOutcome::WriteBlocked {
                reason,
                http_status: Some(403),
            };
        }
        if status.paused
            || matches!(
                status.health,
                RemoteHealthState::AuthRequired
                    | RemoteHealthState::Retrying
                    | RemoteHealthState::Paused
            )
        {
            return RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(
                    status
                        .last_error
                        .clone()
                        .unwrap_or_else(|| mapped.message.clone()),
                ),
            };
        }
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
        let doc_room = RoomKey::doc(session_doc_id(sid));
        let meta_room = RoomKey::meta();
        let session_blocked = status.blocked_rooms.iter().any(|b| {
            b.room == roost_room || b.room == doc_room || (include_meta && b.room == meta_room)
        });
        if session_blocked {
            return outcome_from_blocked_decision(
                classify_blocked_sync_decision(
                    ws,
                    sid,
                    &statuses,
                    e2ee_state,
                    read_only_role,
                    status.blocked_rooms.len().max(1),
                    false,
                    include_meta,
                ),
                status.paused,
                status.last_error.as_deref(),
            );
        }
    }
    match mapped.kind {
        PortErrorKind::Forbidden => RoostUploadOutcome::WriteBlocked {
            reason: mapped.message,
            http_status: Some(403),
        },
        // HTTP 401 / expired sync token is transient (token refresh recovers it), matching
        // Invariant 5 and `session_sync_roost.rs` (`AuthRequired` -> `TransientRetrying`).
        PortErrorKind::Unauthorized => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(mapped.message),
        },
        _ => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(mapped.message),
        },
    }
}

/// Verifies that a `blocked_rooms == 0` `sync_rooms` reply did not leave a paused remote
/// or undrained outbox for THIS session behind, without blaming unrelated blocked rooms.
async fn verify_remote_outbox_drained(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    e2ee_state: Option<&crate::e2ee::E2eeStateV2>,
    read_only_role: bool,
    include_meta: bool,
) -> RoostUploadOutcome {
    let Ok(statuses) = ns.remote_status(Some(DEFAULT_REMOTE_ID)).await else {
        return RoostUploadOutcome::Confirmed;
    };
    let Some(status) = statuses
        .iter()
        .find(|s| s.namespace == ws.0 && s.remote_id == DEFAULT_REMOTE_ID)
        .or_else(|| statuses.iter().find(|s| s.namespace == ws.0))
    else {
        return RoostUploadOutcome::Confirmed;
    };
    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
    let doc_room = RoomKey::doc(session_doc_id(sid));
    let meta_room = RoomKey::meta();
    let session_blocked = status.blocked_rooms.iter().any(|b| {
        b.room == roost_room || b.room == doc_room || (include_meta && b.room == meta_room)
    });
    if session_blocked {
        return outcome_from_blocked_decision(
            classify_blocked_sync_decision(
                ws,
                sid,
                &statuses,
                e2ee_state,
                read_only_role,
                status.blocked_rooms.len().max(1),
                false,
                include_meta,
            ),
            status.paused,
            status.last_error.as_deref(),
        );
    }
    if status.paused || status.health == RemoteHealthState::Paused {
        return RoostUploadOutcome::OfflineOrTimeout {
            reason: status
                .last_error
                .clone()
                .or_else(|| Some("roost_outbox_pending".to_string())),
        };
    }
    if status.health == RemoteHealthState::AuthRequired {
        return RoostUploadOutcome::OfflineOrTimeout {
            reason: status
                .last_error
                .clone()
                .or_else(|| Some("auth_required".to_string())),
        };
    }
    // Workspace-wide WriteDenied (HTTP 403) and Retrying (5xx / network) always apply even when
    // an unrelated room also has an E2EE protection block recorded in `blocked_rooms`.
    if matches!(
        status.health,
        RemoteHealthState::WriteDenied | RemoteHealthState::Retrying
    ) {
        return outcome_from_blocked_decision(
            classify_blocked_sync_decision(
                ws,
                sid,
                &statuses,
                e2ee_state,
                read_only_role,
                1,
                false,
                include_meta,
            ),
            status.paused,
            status.last_error.as_deref(),
        );
    }
    if status.pending_outbox > 0 {
        // An unrelated room blocked on `BlockedDirection::Seal` legitimately keeps its own
        // blocked frame in `pending_outbox` while this session's `[roost_room, doc_room]` pushed.
        let unrelated_seal_block_only = !status.blocked_rooms.is_empty()
            && !session_blocked
            && status
                .blocked_rooms
                .iter()
                .any(|b| b.direction == BlockedDirection::Seal);
        if !unrelated_seal_block_only {
            return RoostUploadOutcome::OfflineOrTimeout {
                reason: status
                    .last_error
                    .clone()
                    .or_else(|| Some("roost_outbox_pending".to_string())),
            };
        }
    }
    RoostUploadOutcome::Confirmed
}

/// Parameters for direct Roost `sendTurn` (normal or `guide=true` steer) orchestration.
pub(crate) struct RoostSendTurnContext<'a> {
    pub runtime: &'a LodyClientRuntime,
    pub ws: &'a WorkspaceId,
    pub ns: &'a Namespace,
    pub sid: &'a SessionId,
    pub doc: &'a DocHandle,
    pub mode: ReadMode,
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

/// Executes a Roost `sendTurn(guide=true)` steer turn without touching Loro `history` or `mq`.
pub(crate) async fn send_roost_guide_turn(
    ctx: RoostSendTurnContext<'_>,
    target_assistant_id: &str,
) -> PortResult<SendTurnResult> {
    let (writer_seed_b64, _owner_hex) = load_roost_writer_identity(ctx.runtime).await?;
    let receipt_doc = persist_roost_control_receipt(
        ctx.doc,
        ctx.mode,
        &ctx.turn_id,
        ctx.user_id,
        Some(target_assistant_id),
    )
    .await?;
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
        is_steer: true,
        meta_fields: ctx.meta_fields,
    });
    let envelope = build_lody_message_envelope(&ctx.turn_id, "primary", &roost_entry);
    let key_b64 = roost_binding_key_b64("message", &ctx.turn_id, "primary");
    atomic_write_and_seal_roost_turn(
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &writer_seed_b64,
        &key_b64,
        &envelope,
    )
    .await?;

    // Never write daemon-owned `:meta` `steerTurnStatuses` from the client: `steerTurnStatuses`
    // is an LWW map where `"pending"` authorizes daemon fallback re-dispatch and would violate
    // Stop containment or clobber daemon updates (`admission.rs:132-137`).
    ctx.session_coord.set_steer_receipt(
        ctx.sid,
        ctx.turn_id.clone(),
        target_assistant_id.to_string(),
        "pending",
    );
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, receipt_doc);

    let remote_configured = ctx.session_coord.is_remote_configured();
    let rpc_fut = async {
        if ctx.target_machine_id.is_empty() {
            return false;
        }
        matches!(
            best_effort_feature_rpc(
                ctx.runtime,
                ctx.ws,
                ctx.target_machine_id,
                "session/steer",
                json!({
                    "sessionId": ctx.sid.0,
                    "expectedTurnId": target_assistant_id,
                    "userTurnId": ctx.turn_id,
                    "userId": ctx.user_id,
                    "timestamp": ctx.iso,
                    "inputConfig": normalized_cfg,
                }),
            )
            .await,
            Ok(reply)
                if reply.get("applied").and_then(Value::as_bool) == Some(true)
                    || reply.get("accepted").and_then(Value::as_bool) == Some(true)
        )
    };
    let upload_fut = sync_roost_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
        false,
    );
    let (rpc_applied, upload) = tokio::join!(rpc_fut, upload_fut);
    if rpc_applied {
        ctx.session_coord.set_steer_receipt(
            ctx.sid,
            ctx.turn_id.clone(),
            target_assistant_id.to_string(),
            "accepted",
        );
        ctx.session_coord
            .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
    }

    drop(
        ctx.session_coord
            .refresh_session(ctx.sid, false, true)
            .await,
    );

    if !rpc_applied
        && let RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } = upload
    {
        return Ok(SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason: Some(reason),
        });
    }

    Ok(SendTurnResult::Uploaded {
        id: ctx.turn_id,
        reason: None,
        awaiting_guide: Some(true),
    })
}

fn meta_indicates_roost_session_busy(meta_fields: &BTreeMap<String, Value>, turn_id: &str) -> bool {
    let status_type = meta_fields
        .get("status")
        .and_then(|s| s.get("type"))
        .and_then(Value::as_str);
    if matches!(
        status_type,
        Some("working" | "running" | "pending" | "processing" | "streaming")
    ) {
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
    if meta_indicates_roost_session_busy(meta_fields, turn_id) {
        return Ok(true);
    }
    let (_, current_doc) = read_session_doc_root(doc, mode).await?;
    let queue_had_items_ahead = current_doc
        .get("mq")
        .and_then(Value::as_array)
        .is_some_and(|mq| {
            mq.iter()
                .enumerate()
                .any(|(i, item)| !mq_item_matches_id(item, i, turn_id))
        });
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

/// Executes a direct (non-queued) Roost `sendTurn` write into `{ws}:sh:{sid}`.
///
/// Ordering invariant (P0-2):
/// 1. Seal turn into local `{ws}:sh:{sid}` + persist `humanInputReceipts` in `:s:<sid>`.
/// 2. Sync `[roost_room, doc_room]` FIRST (`include_meta = false`).
/// 3. Publish `:meta` `latestUserMsgId` ONLY after `RoostUploadOutcome::Confirmed`, so the daemon
///    never retires `missingHistoryUserMsgIds` and iOS `OutboxDispatcher` never deletes its recovery
///    record before the Roost stream upload is confirmed.
/// 4. Once locally sealed in SQLite outbox, never claim `NotSent` — surface `Unknown` on refusal
///    or `Uploaded` on offline/timeout.
pub(crate) async fn send_roost_direct_turn(
    ctx: RoostSendTurnContext<'_>,
) -> PortResult<SendTurnResult> {
    let (writer_seed_b64, _owner_hex) = load_roost_writer_identity(ctx.runtime).await?;
    let receipt_doc =
        persist_roost_control_receipt(ctx.doc, ctx.mode, &ctx.turn_id, ctx.user_id, None).await?;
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
    atomic_write_and_seal_roost_turn(
        ctx.ns,
        ctx.ws,
        ctx.sid,
        &writer_seed_b64,
        &key_b64,
        &envelope,
    )
    .await?;
    ctx.session_coord
        .set_doc_value_and_flush(ctx.sid, receipt_doc);

    let remote_configured = ctx.session_coord.is_remote_configured();
    let upload = sync_roost_upload_bounded(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
        false,
    )
    .await;
    match upload {
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            Ok(SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(reason),
            })
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            Ok(SendTurnResult::Uploaded {
                id: ctx.turn_id,
                reason,
                awaiting_guide: None,
            })
        }
        RoostUploadOutcome::Confirmed => {
            publish_send_meta_cas(
                ctx.runtime,
                ctx.ws,
                ctx.ns,
                ctx.sid,
                &ctx.turn_id,
                ctx.now_ms,
                true,
            )
            .await?;
            if remote_configured {
                drop(
                    tokio::time::timeout(
                        Duration::from_millis(ROOST_UPLOAD_ACK_TIMEOUT_MS),
                        ctx.ns
                            .sync_rooms(vec![RoomKey::meta()], Some(DEFAULT_REMOTE_ID), false),
                    )
                    .await,
                );
            }
            let mut rpc_accepted = None;
            if !ctx.target_machine_id.is_empty()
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
    }
}

/// Promotes a queued `:s:<sid>` `mq` item into the session's Roost stream for `manageMessageQueue(send)`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn promote_roost_queued_item_to_stream(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    mode: ReadMode,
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

    let identity = resolve_promoted_mq_turn_identity(runtime, item, item_id, now_ms).await?;
    let raw_input_config = item
        .get("acpSessionConfig")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");
    let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    let input_config =
        normalize_roost_input_config(&raw_input_config, fallback_prompt, meta_fields);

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
        Err(err) => {
            return Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Rejected,
                reason: Some(err.message),
            });
        }
    };

    let (writer_seed_b64, _owner_hex) = load_roost_writer_identity(runtime).await?;
    drop(
        persist_roost_control_receipt(doc, mode, &identity.turn_id, &identity.user_id, None)
            .await?,
    );

    // Human promotion drops `derivedFrom` so member-signed entries pass TS/Rust E2EE verification.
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
    atomic_write_and_seal_roost_turn(ns, ws, sid, &writer_seed_b64, &key_b64, &envelope).await?;

    // Sync `[roost_room, doc_room]` BEFORE deleting from `mq` or publishing `:meta` `latestUserMsgId`.
    // Because `atomic_write_and_seal_roost_turn` is idempotent, leaving `mq` intact on upload failure
    // prevents queue data loss and allows clean retries without creating duplicate Roost turns.
    let remote_configured = session_coord.is_remote_configured();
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
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason: Some(reason),
            })
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Unknown,
                reason,
            })
        }
        RoostUploadOutcome::Confirmed => {
            let post_mq_doc = remove_mq_item_doc_cas(doc, mode, item_id, true).await?;
            publish_send_meta_cas(runtime, ws, ns, sid, &identity.turn_id, now_ms, true).await?;
            session_coord.set_doc_value_and_flush(sid, post_mq_doc);
            if remote_configured {
                drop(
                    tokio::time::timeout(
                        Duration::from_millis(ROOST_UPLOAD_ACK_TIMEOUT_MS),
                        ns.sync_rooms(
                            vec![RoomKey::doc(session_doc_id(sid)), RoomKey::meta()],
                            Some(DEFAULT_REMOTE_ID),
                            false,
                        ),
                    )
                    .await,
                );
            }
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
            catalog_coord.flush_after_mutation().await?;
            drop(session_coord.refresh_session(sid, false, true).await);
            Ok(ManageMessageQueueResult {
                state: ManageMessageQueueResultState::Ok,
                reason: None,
            })
        }
    }
}

/// Persists `humanInputReceipts`, atomically writes & seals the initial Roost `primary` turn,
/// and confirms upload of `[roost_room, doc_room]` BEFORE `:meta` (`latestUserMsgId`) is published.
///
/// Never allows `:meta` to be published with zero activation signals when an initial prompt failed
/// to confirm upload (which would permanently strand the turn from both Rust and TS daemons):
/// - `Ok(normalized_cfg)`: remote upload confirmed; caller includes `latestUserMsgId` in `:meta`
///   and invokes `dispatch_roost_initial_turn_rpc`.
/// - `Err(Unavailable(reason))`: transient offline/timeout/paused; caller aborts before `:meta`
///   so retries with the same `(sessionId, turnId)` remain idempotent.
/// - `Err(Forbidden(reason))`: terminal/write-blocked refusal; caller aborts before `:meta`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_and_sync_roost_initial_turn(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    mode: ReadMode,
    remote_configured: bool,
    machine_id: &str,
    turn_id: &str,
    user_id: &str,
    iso: &str,
    composed_text: &str,
    raw_input_config: &Value,
    existing_intent: Option<String>,
    meta_kv: &BTreeMap<String, Value>,
) -> PortResult<Value> {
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
    let (writer_seed_b64, _owner_hex) = load_roost_writer_identity(runtime).await?;
    drop(persist_roost_control_receipt(doc, mode, turn_id, user_id, None).await?);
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
    atomic_write_and_seal_roost_turn(ns, ws, sid, &writer_seed_b64, &key_b64, &envelope).await?;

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
        RoostUploadOutcome::Confirmed => Ok(normalized_cfg),
        RoostUploadOutcome::OfflineOrTimeout { reason } => Err(PortError::new(
            PortErrorKind::Unavailable,
            reason.unwrap_or_else(|| "roost_upload_unavailable".to_string()),
        )),
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            Err(PortError::new(PortErrorKind::Forbidden, reason))
        }
    }
}

/// Dispatches the fast-path `session/dispatch-turn` wake RPC after `:meta` is published for an
/// uploaded `createSession` Roost initial turn.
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
) {
    if session_coord.is_remote_configured() {
        drop(
            tokio::time::timeout(
                Duration::from_millis(ROOST_UPLOAD_ACK_TIMEOUT_MS),
                ns.sync_rooms(vec![RoomKey::meta()], Some(DEFAULT_REMOTE_ID), false),
            )
            .await,
        );
    }
    if !machine_id.is_empty()
        && let Ok(reply) = best_effort_feature_rpc(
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
        && reply.get("accepted").and_then(Value::as_bool) == Some(true)
    {
        session_coord.mark_rpc_delivered(sid, turn_id.to_string());
    }
}

#[cfg(test)]
#[path = "roost_write_tests.rs"]
mod tests;
