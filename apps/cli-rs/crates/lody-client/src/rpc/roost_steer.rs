//! Pure-Roost `controlTurn(action=steer)` (`interrupt=true` and `interrupt=false` Step A/B/C/D)
//! and native sealed `supersession` global retirement for burned `CreateOnce` primaries
//! (`REQ-WRITE-04`, `REQ-WRITE-05`, `REQ-WRITE-07`).
//!
//! Roost steer state transitions remain strictly daemon-owned: the client never writes Roost
//! `state:` patches to auto-promote `pending_apply`.

use std::collections::BTreeMap;
use std::sync::Arc;

use lody_mobile_projection::{ControlTurnParams, ControlTurnResult, mq_item_turn_id};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind, RoostParentRef};
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Value, json};

use super::guide_steer::{apply_daemon_recovery_steer_receipt, is_terminal_steer_rejection};
use super::roost_access::{
    RoostReadSync, check_mid_call_local_write_block_reason, find_roost_turn_by_id,
    resolve_canonical_forbidden_reason, resolve_post_commit_error_reason,
};
use super::roost_ops::map_roost_read_error;
use super::roost_upload_confirm::{
    RoostPendingUploadTracker, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::roost_write::{
    AtomicRoostWriteResult, ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUserEntryInput,
    atomic_write_and_seal_roost_turn, atomic_write_and_seal_roost_turn_with_parents,
    build_lody_message_envelope, build_roost_user_entry, clear_pre_sync_roost_unconfirmed_uploads,
    evaluate_mq_caller_authorship, is_hex_bytes, load_roost_writer_identity,
    normalize_roost_input_config, persist_roost_control_receipt, remove_mq_item_doc_cas,
    resolve_roost_e2ee_intent, resolve_roost_promoted_mq_turn_identity, roost_binding_key_b64,
    snapshot_pre_sync_suppressed_uploads,
};
use super::send_replay::mark_steer_unknown;
use super::steer::push_map_entry_set_op;
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, batch_session_meta_cas, best_effort_feature_rpc,
    load_session_meta_fields_cas, now_epoch_ms, now_iso, read_session_doc_root, require_user_id,
    trimmed_str, wire_value_from_json,
};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::rooms::{session_doc_id, session_roost_id};
use crate::roost_index_client::{
    BurnedPrimaryRecord, mark_burned_primary, peek_burned_primary, take_burned_primary,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::util::random_uuid_v4;

/// Explicit (non-positional) queued item matcher preventing positional drift under concurrent edits.
pub(crate) fn mq_item_matches_explicit_id(item: &Value, target_id: &str) -> bool {
    let target = target_id.trim();
    if target.is_empty() {
        return false;
    }
    mq_item_turn_id(item) == Some(target)
        || item.get("id").and_then(Value::as_str).map(str::trim) == Some(target)
        || item.get("$cid").and_then(Value::as_str).map(str::trim) == Some(target)
        || item
            .get("operationId")
            .and_then(Value::as_str)
            .and_then(|s| s.trim().strip_prefix("queue:"))
            == Some(target)
}

/// Stable `burn:<sha256(key)>` anchor for a queued `mq` item across `steer`, `send`, `save`,
/// `remove`, and `interrupt` (`REQ-WRITE-07`).
pub(crate) fn stable_mq_item_key(item: &Value, fallback_id: &str) -> String {
    mq_item_turn_id(item)
        .or_else(|| {
            item.get("$cid")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(fallback_id)
        .to_string()
}

/// Writes and seals a canonical `lodyHistory.kind == "supersession"` turn retiring a burned
/// `CreateOnce` primary (`REQ-WRITE-07`).
///
/// - Uses `businessId = "retire:{physical_lower}"` (39 bytes, always `<= MAX_IDENTITY_TEXT_BYTES`)
///   so repeated burns of the same `mq` item never collide and retries for the same physical turn
///   are strictly idempotent.
/// - Declares `parents = [RoostParentRef { id: physical_lower, hash_hex: hash_lower }]` matching
///   daemon `engine/src/session_loro/roost.rs:468-527` validation.
/// - Carries NO `e2eeIntent` (structure turn verified via Ed25519 seal + blake3 hash).
/// - NEVER records `T_sup` in `lody_mc_supp_v1` (`UnconfirmedUpload`) so projection parses it
///   immediately and hides `T_old` globally once FIFO outbox sync drains `T_old` then `T_sup`.
pub(crate) async fn write_and_seal_roost_supersession(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    owner_b64: &str,
    _old_turn_id: &str,
    physical_turn_id: &str,
    sealed_hash: &str,
) -> PortResult<AtomicRoostWriteResult> {
    if !is_hex_bytes(physical_turn_id, 16) || !is_hex_bytes(sealed_hash, 32) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_supersession_target",
        ));
    }
    let physical_lower = physical_turn_id.to_ascii_lowercase();
    let hash_lower = sealed_hash.to_ascii_lowercase();
    let business_id = format!("retire:{physical_lower}");
    let segment_id = "supersession";
    let envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "supersession",
            "businessId": business_id,
            "segmentId": segment_id,
        },
        "content": {
            "version": "1",
            "supersedes": [physical_lower],
        },
        "attachments": [],
    });
    let key_b64 = roost_binding_key_b64("supersession", &business_id, segment_id);
    let parents = vec![RoostParentRef {
        id: physical_lower,
        hash_hex: hash_lower,
    }];
    atomic_write_and_seal_roost_turn_with_parents(
        ns, ws, sid, owner_b64, &key_b64, &envelope, parents,
    )
    .await
}

/// Read-only lookup of a burned `CreateOnce` primary in `lody_mc_supp_v1` keyed by
/// `stable_mq_key` (`REQ-WRITE-07`). Performs zero Roost writes.
pub(crate) async fn peek_roost_burned_primary(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    stable_mq_key: &str,
) -> PortResult<Option<BurnedPrimaryRecord>> {
    let roost = ns.roost(session_roost_id(ws, sid));
    match peek_burned_primary(&roost, stable_mq_key).await {
        Ok(rec) => Ok(rec),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Persists a burned `CreateOnce` primary record in `lody_mc_supp_v1` AND immediately seals the
/// compensating `supersession` turn into local SQLite Roost when Roost-only 403 / terminal
/// rejection forces keeping `mq` intact (`REQ-WRITE-07`, `P0-1`).
///
/// Sealing `T_sup` immediately ensures that `loro-repo`'s workspace-wide FIFO outbox push never
/// leaks an unretired `T_old` to cloud Roost if 403 clears before the user next interacts with `mq`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_roost_burned_primary(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    owner_b64: &str,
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
    let mut record = BurnedPrimaryRecord {
        logical_turn_id: stable_mq_key.to_string(),
        physical_turn_id: physical_turn_id.to_ascii_lowercase(),
        sealed_hash: sealed_hash.to_ascii_lowercase(),
        burned_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
        supersession_sealed: false,
    };
    // Persist the unretired burn record first (crash-safe: blocks proactive upload drain even if
    // sealing `T_sup` fails or crashes).
    if let Err(err) = mark_burned_primary(&roost, &record).await {
        return Err(map_roost_read_error(runtime, ws, err).await);
    }
    match write_and_seal_roost_supersession(
        ns,
        ws,
        sid,
        owner_b64,
        stable_mq_key,
        &record.physical_turn_id,
        &record.sealed_hash,
    )
    .await
    {
        Ok(_) => {
            record.supersession_sealed = true;
            if let Err(err) = mark_burned_primary(&roost, &record).await {
                return Err(map_roost_read_error(runtime, ws, err).await);
            }
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                session_id = %sid.0,
                turn_id = %record.physical_turn_id,
                error = %err.message,
                "immediate supersession seal on burned primary deferred to next action"
            );
        }
    }
    Ok(())
}

/// Writes and seals the idempotent `supersession` turn retiring `burned` (`REQ-WRITE-07`).
pub(crate) async fn retire_burned_primary_supersession(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    owner_b64: &str,
    burned: &BurnedPrimaryRecord,
) -> PortResult<()> {
    if burned.supersession_sealed {
        return Ok(());
    }
    write_and_seal_roost_supersession(
        ns,
        ws,
        sid,
        owner_b64,
        &burned.logical_turn_id,
        &burned.physical_turn_id,
        &burned.sealed_hash,
    )
    .await?;
    let mut sealed = burned.clone();
    sealed.supersession_sealed = true;
    mark_burned_primary(&ns.roost(session_roost_id(ws, sid)), &sealed)
        .await
        .map_err(|err| match err {
            crate::session_sync_roost::RoostReadError::Port(port) => port,
            crate::session_sync_roost::RoostReadError::ReceiveHalted => {
                PortError::new(PortErrorKind::Forbidden, "e2ee_upgrade_required")
            }
        })
}

/// Removes the burned primary tracking record from `lody_mc_supp_v1` ONLY AFTER the supersession
/// has been written and ownership has transferred / `:s:<sid>` CAS commit succeeded.
pub(crate) async fn clear_roost_burned_primary(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    stable_mq_key: &str,
) -> PortResult<()> {
    let roost = ns.roost(session_roost_id(ws, sid));
    match take_burned_primary(&roost, stable_mq_key).await {
        Ok(_) => Ok(()),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Checks whether `target_id` already exists as an authoritative Roost turn in `{ws}:sh:{sid}`
/// using local caught-up index state.
pub(crate) async fn roost_history_contains_turn_id(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    target_id: &str,
) -> PortResult<bool> {
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    session_coord.ensure_local_owner_hex().await;
    let local_owner_hex = session_coord.roost_projection_options().local_owner_hex;
    match find_roost_turn_by_id(
        ns,
        ws,
        sid,
        target_id,
        RoostReadSync::LocalOnly,
        encrypted,
        local_owner_hex,
    )
    .await
    {
        Ok(Some(_)) => Ok(true),
        Ok(None) => Ok(false),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Ownership status of an existing authoritative Roost primary for `target_id`.
pub(crate) enum ExistingPrimaryOwnership {
    Absent,
    SameOwner { primary_turn_id: String },
    ForeignOwner,
}

/// Checks whether `target_id` already exists as an authoritative Roost primary turn and classifies
/// whether it was authored by `local_owner_hex` or a different writer.
///
/// - `SameOwner`: allows Step B to replay cleanly without invoking `CreateOnce` again (avoiding
///   `RoostErrorKind::Conflict` if a paused retry changed `now_iso` or predated receipt indexing),
///   so Step C removes any stuck `mq` row and Step D skips duplicate RPCs (`replayed == true`).
/// - `ForeignOwner`: rejected before any writes to prevent cross-device duplicate primaries.
pub(crate) async fn inspect_roost_existing_primary_ownership(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    session_coord: &WorkspaceSessionCoordinator,
    target_id: &str,
    local_owner_hex: &str,
) -> PortResult<ExistingPrimaryOwnership> {
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    session_coord.ensure_local_owner_hex().await;
    let proj_owner_hex = session_coord.roost_projection_options().local_owner_hex;
    match find_roost_turn_by_id(
        ns,
        ws,
        sid,
        target_id,
        RoostReadSync::LocalOnly,
        encrypted,
        proj_owner_hex,
    )
    .await
    {
        Ok(Some(found)) => {
            if found
                .primary_owner_hex
                .eq_ignore_ascii_case(local_owner_hex)
            {
                Ok(ExistingPrimaryOwnership::SameOwner {
                    primary_turn_id: found.primary_turn_id,
                })
            } else {
                Ok(ExistingPrimaryOwnership::ForeignOwner)
            }
        }
        Ok(None) => Ok(ExistingPrimaryOwnership::Absent),
        Err(err) => Err(map_roost_read_error(runtime, ws, err).await),
    }
}

/// Strictly monotonically bumps `:meta.messageQueueUpdatedAt` (`max(now_ms, prev + 1)`) and
/// advances `lastUserActivityAt` without touching `latestUserMsgId` or `lastCanceledTurn`.
async fn bump_meta_queue_and_activity_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    now_ms: u64,
) -> PortResult<()> {
    let doc_id = session_doc_id(sid);
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let prev_updated = fields
            .get("messageQueueUpdatedAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_updated = now_ms.max(prev_updated.saturating_add(1));
        let prev_activity = fields
            .get("lastUserActivityAt")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let next_activity = prev_activity.max(now_ms);
        let ops = vec![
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
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Err(PortError::new(PortErrorKind::Forbidden, block_reason));
        }
        if (batch_session_meta_cas(ns, room_tx_id, ops).await?).is_ok() {
            return Ok(());
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "messageQueueUpdatedAt update conflicted after CAS retries",
    ))
}

/// Resolves the authoritative `:meta.machineId` for Roost machine-targeted operations
/// (`controlTurn(steer)` and `manageMessageQueue(send)`), rejecting stale caller `machineId`
/// with `"session_owner_changed"` (matching TS `session.ts:4213-4217` and `6476-6481`).
pub(crate) fn resolve_authoritative_roost_machine_id(
    meta_fields: &BTreeMap<String, Value>,
    caller_machine_id: &str,
    require_caller: bool,
) -> Result<String, &'static str> {
    let Some(meta_mid) = trimmed_str(meta_fields.get("machineId")) else {
        return Err("machine_unavailable");
    };
    let caller_mid = caller_machine_id.trim();
    if caller_mid.is_empty() {
        if require_caller {
            return Err("machine_unavailable");
        }
    } else if caller_mid != meta_mid {
        return Err("session_owner_changed");
    }
    Ok(meta_mid)
}

fn roost_interrupt_target<'a>(
    root: &'a Value,
    parsed: &ControlTurnParams,
    current: Option<&str>,
    meta_fields: &BTreeMap<String, Value>,
) -> Result<(usize, &'a Value, String), &'static str> {
    if parsed.turn_id.trim().is_empty() || current != Some(parsed.turn_id.trim()) {
        return Err("stale_turn");
    }
    let machine_id = resolve_authoritative_roost_machine_id(meta_fields, &parsed.machine_id, true)?;
    let id = parsed.message_id.as_deref().unwrap_or_default().trim();
    let (index, item) = root
        .get("mq")
        .unwrap_or(&serde_json::Value::Null)
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .find(|(_, item)| mq_item_matches_explicit_id(item, id))
        .ok_or("message_not_queued")?;
    if item.get("isEditing").unwrap_or(&serde_json::Value::Null) == true
        || (index != 0 && item.get("paused").unwrap_or(&serde_json::Value::Null) != true)
    {
        return Err("message_not_first");
    }
    if !item
        .get("acpSessionConfig")
        .is_some_and(serde_json::Value::is_object)
        || mq_item_turn_id(item).is_none()
    {
        return Err("invalid_queue");
    }
    Ok((index, item, machine_id))
}

fn is_duplicate_mq_or_doc_history_target(
    root: &Value,
    self_idx: usize,
    candidate_id: &str,
) -> bool {
    root.get("history")
        .unwrap_or(&serde_json::Value::Null)
        .as_array()
        .into_iter()
        .flatten()
        .any(|row| row.get("id").unwrap_or(&serde_json::Value::Null) == candidate_id)
        || root
            .get("mq")
            .unwrap_or(&serde_json::Value::Null)
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .any(|(i, row)| i != self_idx && mq_item_matches_explicit_id(row, candidate_id))
}

/// Pure-Roost `controlTurn(action=steer, interrupt=true)` (`REQ-WRITE-04`, `REQ-WRITE-07`).
///
/// Never writes a Roost primary turn or deletes `mq`: prepares/re-signs `mq[idx]` (retiring any
/// burned primary via sealed `supersession`), confirms `[doc]` (and `[roost]` if supersession was
/// written) and `[:meta]` uploads, then invokes `session/cancel { sessionId, turnId, pauseInbox: false }`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn steer_roost_interrupt(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    root_val: &Value,
    meta_fields: &BTreeMap<String, Value>,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    parsed: &ControlTurnParams,
    current: Option<&str>,
) -> PortResult<ControlTurnResult> {
    let not_applied = |reason: &str| ControlTurnResult::NotApplied {
        reason: Some(reason.to_string()),
    };
    let (item_idx, item, machine_id) =
        match roost_interrupt_target(root_val, parsed, current, meta_fields) {
            Ok(target) => target,
            Err(reason) => return Ok(not_applied(reason)),
        };
    let message_id = parsed.message_id.as_deref().unwrap_or_default().trim();
    let expected_turn_id = parsed.turn_id.trim();
    let is_paused = item.get("paused").and_then(Value::as_bool) == Some(true);
    let base_id = mq_item_turn_id(item).unwrap_or(message_id);
    if session_coord.is_uncertain_input(sid, message_id)
        || session_coord.is_uncertain_input(sid, base_id)
    {
        return Ok(not_applied("message_not_queued"));
    }
    let stable_mq_key = stable_mq_item_key(item, message_id);

    let burned_primary = match peek_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
    {
        Ok(burned) => burned,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };
    let has_burned_primary = burned_primary.is_some();

    let raw_cfg = item
        .get("acpSessionConfig")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");
    let normalized_cfg = normalize_roost_input_config(&raw_cfg, fallback_prompt, meta_fields);
    let authorship = match evaluate_mq_caller_authorship(
        runtime,
        ws,
        root_val,
        item,
        base_id,
        has_burned_primary,
        &raw_cfg,
        &normalized_cfg,
    ) {
        Ok(plan) => plan,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };
    let has_derived_from = authorship.has_derived_from;
    let has_derived_from_key = item.get("derivedFrom").is_some();
    let initial_item_user_id = authorship.item_user_id;
    let has_dirty_steer_keys = raw_cfg.as_object().is_some_and(|fields| {
        [
            "_lodyDeliveryKind",
            "_lodySteerTarget",
            "_lodySteerMode",
            "e2eeIntent",
        ]
        .iter()
        .any(|key| fields.contains_key(*key))
    });

    let steer_msg_id = if has_burned_primary {
        random_uuid_v4()?
    } else if is_paused {
        format!("queue-resend:{base_id}")
    } else {
        base_id.to_string()
    };
    if is_duplicate_mq_or_doc_history_target(root_val, item_idx, &steer_msg_id) {
        return Ok(not_applied("message_not_queued"));
    }
    if !has_burned_primary {
        match roost_history_contains_turn_id(runtime, ns, ws, sid, session_coord, &steer_msg_id)
            .await
        {
            Ok(true) => return Ok(not_applied("message_not_queued")),
            Ok(false) => {}
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        }
    }

    let now_ms = now_epoch_ms(runtime);
    let now_timestamp = now_iso(now_ms);
    let needs_row_prep = is_paused
        || has_burned_primary
        || has_derived_from
        || has_derived_from_key
        || has_dirty_steer_keys
        || initial_item_user_id.is_none()
        || authorship.takes_caller_authorship;
    let caller_user_id = if needs_row_prep {
        match require_user_id(runtime, None).await {
            Ok(id) => Some(id),
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        }
    } else {
        None
    };

    let mut burned_retired = false;
    if needs_row_prep {
        let takes_caller_authorship = authorship.takes_caller_authorship || has_derived_from_key;
        let user_id = if takes_caller_authorship {
            match caller_user_id.clone() {
                Some(id) => id,
                None => require_user_id(runtime, None).await?,
            }
        } else {
            match initial_item_user_id
                .clone()
                .or_else(|| caller_user_id.clone())
            {
                Some(id) => id,
                None => require_user_id(runtime, None).await?,
            }
        };
        let existing_intent = if takes_caller_authorship {
            None
        } else {
            trimmed_str(item.get("e2eeIntent"))
        };
        let e2ee_intent = match resolve_roost_e2ee_intent(
            runtime,
            ws,
            &machine_id,
            sid,
            &steer_msg_id,
            &raw_cfg,
            &normalized_cfg,
            existing_intent,
        )
        .await
        {
            Ok(intent) => intent,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        };

        let burned_owner_b64 = if burned_primary.is_some() {
            match load_roost_writer_identity(runtime).await {
                Ok((seed, _)) => Some(seed),
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    return Ok(not_applied(&reason));
                }
                Err(err) => return Err(err),
            }
        } else {
            None
        };

        let mut updated_doc = None;
        let mut committed = false;
        let mut supersession_written = false;
        let mut prep_abort_reason: Option<String> = None;
        for _attempt in 0..S3_S4_CAS_RETRIES {
            let (room_tx_id, fresh) = match read_session_doc_root(doc, ReadMode::LocalOnly).await {
                Ok(pair) => pair,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    prep_abort_reason = Some(
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await,
                    );
                    break;
                }
                Err(err) => {
                    if supersession_written {
                        drop(session_coord.refresh_session(sid, false, true).await);
                    }
                    return Err(err);
                }
            };
            let fresh_mq = fresh
                .get("mq")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let Some((cur_idx, cur_item)) = fresh_mq
                .iter()
                .enumerate()
                .find(|(_, entry)| mq_item_matches_explicit_id(entry, message_id))
            else {
                prep_abort_reason = Some("message_not_queued".to_string());
                break;
            };
            let cur_paused = cur_item.get("paused").and_then(Value::as_bool) == Some(true);
            if cur_item
                .get("isEditing")
                .unwrap_or(&serde_json::Value::Null)
                == true
                || (cur_idx != 0 && !cur_paused)
            {
                prep_abort_reason = Some("message_not_first".to_string());
                break;
            }
            if !cur_item
                .get("acpSessionConfig")
                .is_some_and(serde_json::Value::is_object)
                || mq_item_turn_id(cur_item).is_none()
            {
                prep_abort_reason = Some("invalid_queue".to_string());
                break;
            }
            if mq_item_turn_id(cur_item) != Some(base_id)
                || (cur_paused != is_paused && !has_burned_primary)
                || (cur_item.get("derivedFrom").is_some_and(|v| !v.is_null()) != has_derived_from)
                || trimmed_str(cur_item.get("userId")) != initial_item_user_id
                || cur_item
                    .get("acpSessionConfig")
                    .cloned()
                    .unwrap_or_else(|| json!({}))
                    != raw_cfg
            {
                prep_abort_reason = Some("steer_unconfirmed".to_string());
                break;
            }
            if is_duplicate_mq_or_doc_history_target(&fresh, cur_idx, &steer_msg_id) {
                prep_abort_reason = Some("message_not_queued".to_string());
                break;
            }

            let mut ops = Vec::new();
            let target_idx = if cur_idx > 0 && cur_paused {
                ops.push(json!({
                    "op": "move",
                    "from": ["mq", cur_idx],
                    "to": ["mq", 0],
                }));
                0
            } else {
                cur_idx
            };
            if cur_paused {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "paused"],
                    "value": false,
                }));
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "timestamp"],
                    "value": now_timestamp.clone(),
                }));
            }
            if cur_paused || has_burned_primary {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "userTurnId"],
                    "value": steer_msg_id,
                }));
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "operationId"],
                    "value": format!("queue:{steer_msg_id}"),
                }));
            }
            if takes_caller_authorship {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "userId"],
                    "value": user_id,
                }));
                if cur_item.get("author").is_some() {
                    ops.push(json!({
                        "op": "unset",
                        "path": ["mq", target_idx, "author"],
                    }));
                }
                if cur_item.get("userName").is_some() {
                    ops.push(json!({
                        "op": "unset",
                        "path": ["mq", target_idx, "userName"],
                    }));
                }
            }
            if cur_item.get("derivedFrom").is_some() {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", target_idx, "derivedFrom"],
                }));
            }
            ops.push(json!({
                "op": "set",
                "path": ["mq", target_idx, "acpSessionConfig"],
                "value": normalized_cfg.clone(),
            }));
            if let Some(ref intent) = e2ee_intent {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", target_idx, "e2eeIntent"],
                    "value": intent,
                }));
            }
            push_map_entry_set_op(
                &mut ops,
                &fresh,
                "humanInputReceipts",
                &steer_msg_id,
                json!({ "userId": user_id }),
            );
            if fresh
                .get("meta")
                .and_then(|v| v.get("queuePaused"))
                .unwrap_or(&serde_json::Value::Null)
                == true
            {
                ops.push(json!({
                    "op": "set",
                    "path": ["meta", "queuePaused"],
                    "value": false,
                }));
            }

            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                prep_abort_reason = Some(block_reason);
                break;
            }
            if let Some(ref burned) = burned_primary
                && !supersession_written
            {
                let owner_b64 = burned_owner_b64.as_deref().ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::Internal,
                        "missing preloaded roost owner for burned primary",
                    )
                })?;
                if let Err(err) =
                    retire_burned_primary_supersession(ns, ws, sid, owner_b64, burned).await
                {
                    if err.kind == PortErrorKind::Forbidden {
                        prep_abort_reason = Some(
                            resolve_canonical_forbidden_reason(runtime, ws, &err.message, false)
                                .await,
                        );
                        break;
                    }
                    return Err(err);
                }
                supersession_written = true;
                if let Some(block_reason) =
                    check_mid_call_local_write_block_reason(runtime, ws).await
                {
                    prep_abort_reason = Some(block_reason);
                    break;
                }
            }

            match apply_doc_patch_cas(doc, ops, room_tx_id).await {
                Ok(Ok(_)) => {
                    if burned_primary.is_some() {
                        if let Err(err) =
                            clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
                        {
                            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                            drop(session_coord.refresh_session(sid, false, true).await);
                            return Ok(not_applied(&reason));
                        }
                        burned_retired = true;
                    }
                    if let Ok((_, after)) = read_session_doc_root(doc, ReadMode::LocalOnly).await {
                        updated_doc = Some(after);
                    }
                    committed = true;
                    break;
                }
                Ok(Err(())) => continue,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    prep_abort_reason = Some(
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await,
                    );
                    break;
                }
                Err(err) => {
                    if supersession_written {
                        drop(session_coord.refresh_session(sid, false, true).await);
                    }
                    return Err(err);
                }
            }
        }
        if let Some(reason) = prep_abort_reason {
            if supersession_written {
                drop(session_coord.refresh_session(sid, false, true).await);
            }
            return Ok(not_applied(&reason));
        }
        if !committed {
            if supersession_written {
                drop(session_coord.refresh_session(sid, false, true).await);
            }
            return Ok(not_applied("queue_changed"));
        }
        if let Some(after) = updated_doc {
            session_coord.set_doc_value_and_flush(sid, after);
        }
    } else {
        // Leave an unpaused, unburned, clean head item's `mq` row intact; only attach a missing
        // caller-owned human receipt or clear `meta.queuePaused` when needed (`#4770`).
        let mut updated_doc = None;
        let mut committed = false;
        for _attempt in 0..S3_S4_CAS_RETRIES {
            let (room_tx_id, fresh) = match read_session_doc_root(doc, ReadMode::LocalOnly).await {
                Ok(pair) => pair,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    return Ok(not_applied(&reason));
                }
                Err(err) => return Err(err),
            };
            let fresh_mq = fresh
                .get("mq")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let Some((cur_idx, cur_item)) = fresh_mq
                .iter()
                .enumerate()
                .find(|(_, entry)| mq_item_matches_explicit_id(entry, message_id))
            else {
                return Ok(not_applied("message_not_queued"));
            };
            if cur_item
                .get("isEditing")
                .unwrap_or(&serde_json::Value::Null)
                == true
                || cur_idx != 0
            {
                return Ok(not_applied("message_not_first"));
            }
            if cur_item.get("paused").and_then(Value::as_bool) == Some(true)
                || mq_item_turn_id(cur_item) != Some(base_id)
                || trimmed_str(cur_item.get("userId")) != initial_item_user_id
                || cur_item
                    .get("acpSessionConfig")
                    .cloned()
                    .unwrap_or_else(|| json!({}))
                    != raw_cfg
            {
                return Ok(not_applied("steer_unconfirmed"));
            }
            if is_duplicate_mq_or_doc_history_target(&fresh, cur_idx, &steer_msg_id) {
                return Ok(not_applied("message_not_queued"));
            }
            let fresh_receipt_matches = initial_item_user_id.as_deref().is_some_and(|uid| {
                fresh
                    .get("humanInputReceipts")
                    .and_then(|m| m.get(&steer_msg_id))
                    .and_then(|r| r.get("userId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    == Some(uid)
            });
            if !fresh_receipt_matches {
                return Ok(not_applied("steer_unconfirmed"));
            }
            let mut ops = Vec::new();
            if fresh
                .get("meta")
                .and_then(|v| v.get("queuePaused"))
                .unwrap_or(&serde_json::Value::Null)
                == true
            {
                ops.push(json!({
                    "op": "set",
                    "path": ["meta", "queuePaused"],
                    "value": false,
                }));
            }
            if ops.is_empty() {
                committed = true;
                break;
            }
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                return Ok(not_applied(&block_reason));
            }
            match apply_doc_patch_cas(doc, ops, room_tx_id).await {
                Ok(Ok(_)) => {
                    if let Ok((_, after)) = read_session_doc_root(doc, ReadMode::LocalOnly).await {
                        updated_doc = Some(after);
                    }
                    committed = true;
                    break;
                }
                Ok(Err(())) => continue,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    return Ok(not_applied(&reason));
                }
                Err(err) => return Err(err),
            }
        }
        if !committed {
            return Ok(not_applied("queue_changed"));
        }
        if let Some(after) = updated_doc {
            session_coord.set_doc_value_and_flush(sid, after);
        }
    }

    let remote_configured = session_coord.is_remote_configured();
    let cloud_synced = remote_configured || runtime.remote_streams_configured();
    let pre_sync_suppressed = if burned_retired && cloud_synced {
        match snapshot_pre_sync_suppressed_uploads(runtime, ns, ws, sid).await {
            Ok(set) => set,
            Err(err) => {
                let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(not_applied(&reason));
            }
        }
    } else {
        std::collections::HashSet::new()
    };

    let mut confirm_rooms = vec![RoomKey::doc(session_doc_id(sid))];
    if burned_retired {
        confirm_rooms.push(RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(ws, sid),
        ));
    }
    let doc_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &confirm_rooms,
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match doc_upload {
        RoostUploadOutcome::Confirmed => {
            if burned_retired && cloud_synced {
                if let Err(err) = clear_pre_sync_roost_unconfirmed_uploads(
                    runtime,
                    ns,
                    ws,
                    sid,
                    session_coord,
                    &pre_sync_suppressed,
                )
                .await
                {
                    let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(not_applied(&reason));
                }
                drop(session_coord.refresh_session(sid, false, true).await);
            }
        }
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            if burned_retired {
                drop(session_coord.refresh_session(sid, false, true).await);
            }
            return Ok(not_applied(&reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            if burned_retired {
                drop(session_coord.refresh_session(sid, false, true).await);
            }
            return Ok(not_applied(
                reason.as_deref().unwrap_or("steer_unconfirmed"),
            ));
        }
    }

    if let Err(err) = bump_meta_queue_and_activity_cas(runtime, ws, ns, sid, now_ms).await {
        let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
        return Ok(not_applied(&reason));
    }
    let meta_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[RoomKey::meta()],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match meta_upload {
        RoostUploadOutcome::Confirmed => {
            drop(catalog_coord.flush_after_mutation().await);
        }
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            return Ok(not_applied(&reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            return Ok(not_applied(
                reason.as_deref().unwrap_or("steer_unconfirmed"),
            ));
        }
    }

    let cancel = best_effort_feature_rpc(
        runtime,
        ws,
        &machine_id,
        "session/cancel",
        json!({
            "sessionId": sid.0,
            "turnId": expected_turn_id,
            "pauseInbox": false,
        }),
    );
    match tokio::time::timeout(std::time::Duration::from_secs(5), cancel).await {
        Ok(Ok(reply))
            if reply.get("type").unwrap_or(&serde_json::Value::Null)
                == "session/cancel_response"
                && reply.get("sessionId").unwrap_or(&serde_json::Value::Null) == &sid.0
                && reply.get("success").unwrap_or(&serde_json::Value::Null) == true =>
        {
            Ok(ControlTurnResult::Applied)
        }
        _ => Ok(not_applied("steer_unconfirmed")),
    }
}

/// Pure-Roost non-interrupt `controlTurn(action=steer)` ownership transfer (`REQ-WRITE-05`,
/// `REQ-WRITE-07`).
///
/// - Step A: Write `humanInputReceipts` + `lodySteerLinks` and confirm `[doc]` upload first
///   (workspace-level 403/offline exits cleanly with 0 Roost writes and `mq` intact).
/// - Step B: Write any `supersession` retiring a burned primary, seal `pending_apply` primary,
///   track via `RoostPendingUploadTracker`, and confirm `[roost]` upload:
///   - Roost-only 403 / Terminal: keep `mq`, set `last_error_403 = true`, record burned primary
///     keyed by `stable_mq_key` -> `NotApplied`.
///   - `OfflineOrTimeout`: mark `uncertain_input` + `"unknown"` receipt, immediately CAS-delete
///     `mq` (no editable duplicate), clear any retired burn -> `NotApplied` without calling RPC.
///   - `Confirmed`: clear pre-sync suppression via `upload_tracker.finish` and proceed to Step C.
/// - Step C: CAS-delete `mq`, clear any retired burn, confirm `[doc]` upload BEFORE RPC.
/// - Step D: Guard `!write_res.replayed`, fire `session/steer` (strictly NO `e2eeIntent`), reuse
///   `guide_steer` receipt classification, NEVER write client Roost `state:` promotion patches.
#[allow(clippy::too_many_arguments)]
pub(super) async fn steer_roost_queued_input(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    root_val: &Value,
    meta_fields: &BTreeMap<String, Value>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    parsed: &ControlTurnParams,
    active_turn_id: Option<&str>,
) -> PortResult<ControlTurnResult> {
    let not_applied = |reason: &str| ControlTurnResult::NotApplied {
        reason: Some(reason.to_string()),
    };
    let Some(message_id) = parsed
        .message_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: messageId is required to steer",
        ));
    };
    let mq = root_val
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let Some((item_idx, item)) = mq
        .iter()
        .enumerate()
        .find(|(_, entry)| mq_item_matches_explicit_id(entry, message_id))
    else {
        return Ok(not_applied("message_not_queued"));
    };
    if item.get("isEditing").unwrap_or(&serde_json::Value::Null) == true {
        return Ok(not_applied("message_not_queued"));
    }
    let base_id = mq_item_turn_id(item).unwrap_or(message_id);
    if session_coord.is_uncertain_input(sid, message_id)
        || session_coord.is_uncertain_input(sid, base_id)
    {
        return Ok(not_applied("message_not_queued"));
    }
    let requested_turn_id = parsed.turn_id.trim();
    let expected_turn_id = if !requested_turn_id.is_empty() {
        if active_turn_id != Some(requested_turn_id) {
            return Ok(not_applied("stale_turn"));
        }
        requested_turn_id
    } else {
        let Some(active) = active_turn_id else {
            return Ok(not_applied("no-active-turn"));
        };
        active
    };
    let machine_id =
        match resolve_authoritative_roost_machine_id(meta_fields, &parsed.machine_id, false) {
            Ok(mid) => mid,
            Err(reason) => return Ok(not_applied(reason)),
        };
    let Some(rpc_input_config) = item
        .get("acpSessionConfig")
        .filter(|v| v.is_object())
        .cloned()
    else {
        return Ok(not_applied("message_not_queued"));
    };

    let now_ms = now_epoch_ms(runtime);
    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");
    let stable_mq_key = stable_mq_item_key(item, message_id);

    let burned_primary = match peek_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
    {
        Ok(rec) => rec,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };

    let normalized_cfg =
        normalize_roost_input_config(&rpc_input_config, fallback_prompt, meta_fields);
    let identity = match resolve_roost_promoted_mq_turn_identity(
        runtime,
        ws,
        root_val,
        item,
        message_id,
        burned_primary.is_some(),
        &rpc_input_config,
        &normalized_cfg,
        now_ms,
    )
    .await
    {
        Ok(id) => id,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };

    let duplicate_in_other_mq = mq
        .iter()
        .enumerate()
        .any(|(i, row)| i != item_idx && mq_item_matches_explicit_id(row, &identity.turn_id));
    if duplicate_in_other_mq {
        return Ok(not_applied("message_not_queued"));
    }
    let (owner_b64, owner_hex) = match load_roost_writer_identity(runtime).await {
        Ok(pair) => pair,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };
    let existing_same_owner_primary = if burned_primary.is_none() {
        match inspect_roost_existing_primary_ownership(
            runtime,
            ns,
            ws,
            sid,
            session_coord,
            &identity.turn_id,
            &owner_hex,
        )
        .await
        {
            Ok(ExistingPrimaryOwnership::ForeignOwner) => {
                return Ok(not_applied("message_not_queued"));
            }
            Ok(ExistingPrimaryOwnership::SameOwner { primary_turn_id }) => Some(primary_turn_id),
            Ok(ExistingPrimaryOwnership::Absent) => None,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        }
    } else {
        None
    };

    let e2ee_intent = match resolve_roost_e2ee_intent(
        runtime,
        ws,
        &machine_id,
        sid,
        &identity.turn_id,
        &rpc_input_config,
        &normalized_cfg,
        identity.existing_intent,
    )
    .await
    {
        Ok(intent) => intent,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };
    let remote_configured = session_coord.is_remote_configured();
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let rpc_user_id = if encrypted {
        match require_user_id(runtime, None).await {
            Ok(uid) => uid,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(not_applied(&reason));
            }
            Err(err) => return Err(err),
        }
    } else {
        identity.user_id.clone()
    };
    let doc_room = RoomKey::doc(session_doc_id(sid));

    // Step A: Persist `:s:<sid>` receipt + steer link and confirm `[doc]` upload BEFORE any Roost
    // write so workspace-level 403 / offline exits cleanly with 0 Roost writes and `mq` intact.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        return Ok(not_applied(&block_reason));
    }
    let receipt_doc = match persist_roost_control_receipt(
        doc,
        ReadMode::LocalOnly,
        &identity.turn_id,
        &identity.user_id,
        Some(expected_turn_id),
    )
    .await
    {
        Ok(doc_val) => doc_val,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(not_applied(&reason));
        }
        Err(err) => return Err(err),
    };
    session_coord.set_doc_value_and_flush(sid, receipt_doc);
    let doc_pre_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match doc_pre_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            return Ok(not_applied(&reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            return Ok(not_applied(
                reason.as_deref().unwrap_or("roost_upload_unconfirmed"),
            ));
        }
    }

    // Step B: Retire any burned primary via idempotent `supersession`, then atomically write and
    // seal `T_new` (`status: "pending_apply"`), track via `RoostPendingUploadTracker`, and confirm
    // `[roost]` upload.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        return Ok(not_applied(&block_reason));
    }
    if let Some(ref burned) = burned_primary {
        if let Err(err) = retire_burned_primary_supersession(ns, ws, sid, &owner_b64, burned).await
        {
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(not_applied(&reason));
        }
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(not_applied(&block_reason));
        }
    }
    let write_res = if let Some(primary_turn_id) = existing_same_owner_primary {
        AtomicRoostWriteResult {
            turn_id_hex: Some(primary_turn_id),
            sealed_hash: None,
            replayed: true,
        }
    } else {
        let roost_entry = build_roost_user_entry(RoostUserEntryInput {
            turn_id: &identity.turn_id,
            user_id: &identity.user_id,
            timestamp: &identity.timestamp,
            input_config: &normalized_cfg,
            fallback_prompt,
            author: identity.author.as_ref(),
            user_name: identity.user_name.as_deref(),
            e2ee_intent: e2ee_intent.as_deref(),
            derived_from: None,
            background_task_id: item.get("backgroundTaskId").and_then(Value::as_str),
            is_steer: true,
            meta_fields,
        });
        let envelope = build_lody_message_envelope(&identity.turn_id, "primary", &roost_entry);
        let key_b64 = roost_binding_key_b64("message", &identity.turn_id, "primary");
        match atomic_write_and_seal_roost_turn(ns, ws, sid, &owner_b64, &key_b64, &envelope).await {
            Ok(res) => res,
            Err(err) => {
                let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(not_applied(&reason));
            }
        }
    };

    let upload_tracker = match RoostPendingUploadTracker::begin(
        runtime,
        ns,
        ws,
        sid,
        session_coord,
        &write_res,
        "steer_turn",
        &identity.turn_id,
        now_ms,
        remote_configured,
    )
    .await
    {
        Ok(tracker) => tracker,
        Err(err) => {
            mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(not_applied(&reason));
        }
    };

    let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(ws, sid));
    let roost_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        &[roost_room],
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    if let Err(err) = upload_tracker.finish(runtime, ws, &roost_upload).await {
        mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
        let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(not_applied(&reason));
    }

    match roost_upload {
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            // Roost-only 403 / terminal: keep `mq`, `upload_tracker.finish` already persisted
            // `last_error_403 = true`, immediately seal compensating `supersession(T_old)` in
            // local SQLite, and record `burn:` so later actions rotate `userTurnId` (`REQ-WRITE-07`).
            if let Err(err) = record_roost_burned_primary(
                runtime,
                ns,
                ws,
                sid,
                &owner_b64,
                &stable_mq_key,
                &write_res,
                now_ms,
            )
            .await
            {
                lody_telemetry::tracing::warn!(
                    session_id = %sid.0,
                    error = %err.message,
                    "record_roost_burned_primary failed in steer_roost_queued_input"
                );
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(not_applied(&reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            // `T_new` is durable in local SQLite outbox: mark uncertain + `"unknown"` receipt and
            // immediately CAS-remove `mq` so no editable duplicate survives; skip `session/steer`.
            mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(not_applied(&block_reason));
            }
            match remove_mq_item_doc_cas(doc, ReadMode::LocalOnly, message_id, false).await {
                Ok(post_mq_doc) => {
                    if burned_primary.is_some()
                        && let Err(err) =
                            clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
                    {
                        let fail_reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                        session_coord.set_doc_value_and_flush(sid, post_mq_doc);
                        drop(session_coord.refresh_session(sid, false, true).await);
                        return Ok(not_applied(&fail_reason));
                    }
                    session_coord.set_doc_value_and_flush(sid, post_mq_doc);
                }
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let fail_reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    drop(session_coord.refresh_session(sid, false, true).await);
                    return Ok(not_applied(&fail_reason));
                }
                Err(err) => {
                    lody_telemetry::tracing::debug!(
                        session_id = %sid.0,
                        error = %err.message,
                        "mq cleanup after offline/timeout steer skipped"
                    );
                }
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(not_applied(
                reason.as_deref().unwrap_or("roost_upload_unconfirmed"),
            ));
        }
        RoostUploadOutcome::Confirmed => {}
    }

    // Step C: Transfer ownership BEFORE `session/steer` RPC by CAS-removing `mq` (by original
    // `message_id`), clearing any retired burn entry, and confirming `[doc]` upload.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(not_applied(&block_reason));
    }
    let post_mq_doc =
        match remove_mq_item_doc_cas(doc, ReadMode::LocalOnly, message_id, false).await {
            Ok(doc_val) => doc_val,
            Err(err) => {
                mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
                drop(session_coord.refresh_session(sid, false, true).await);
                let fail_reason = if err.kind == PortErrorKind::Forbidden {
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await
                } else {
                    "steer_outcome_unknown".to_string()
                };
                return Ok(not_applied(&fail_reason));
            }
        };
    if burned_primary.is_some()
        && let Err(err) = clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
    {
        session_coord.set_doc_value_and_flush(sid, post_mq_doc);
        mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
        let fail_reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(not_applied(&fail_reason));
    }
    session_coord.set_doc_value_and_flush(sid, post_mq_doc);
    let doc_remove_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match doc_remove_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(not_applied(&reason));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(not_applied(
                reason.as_deref().unwrap_or("roost_upload_unconfirmed"),
            ));
        }
    }

    // Defense-in-depth TOCTOU replay guard: never re-fire `session/steer` for a replayed `CreateOnce`.
    if write_res.replayed {
        mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(not_applied("steer_outcome_unknown"));
    }

    // Step D: Mark `"confirming"`, send `session/steer` (strictly NO `e2eeIntent`), and classify
    // via daemon-owned `REQ-WRITE-03` semantics without writing any client Roost `state:` patches.
    session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
    session_coord.set_steer_receipt(
        sid,
        identity.turn_id.clone(),
        expected_turn_id.to_string(),
        "confirming",
    );
    let rpc_res = best_effort_feature_rpc(
        runtime,
        ws,
        &machine_id,
        "session/steer",
        json!({
            "sessionId": sid.0,
            "expectedTurnId": expected_turn_id,
            "userTurnId": identity.turn_id,
            "userId": rpc_user_id,
            "timestamp": identity.timestamp,
            "inputConfig": normalized_cfg,
        }),
    )
    .await;

    let result = match rpc_res {
        Ok(reply) => {
            let applied = reply.get("applied").unwrap_or(&serde_json::Value::Null) == true;
            if reply.get("type").unwrap_or(&serde_json::Value::Null) != "session/steer_response"
                || reply.get("sessionId").unwrap_or(&serde_json::Value::Null) != &sid.0
                || reply.get("userTurnId").unwrap_or(&serde_json::Value::Null) != &identity.turn_id
                || !reply
                    .get("applied")
                    .is_some_and(serde_json::Value::is_boolean)
                || applied
                    != (reply.get("disposition").unwrap_or(&serde_json::Value::Null) == "applied")
            {
                mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(not_applied("steer_outcome_unknown"));
            }
            if applied {
                session_coord.set_steer_receipt(
                    sid,
                    identity.turn_id.clone(),
                    expected_turn_id.to_string(),
                    "accepted",
                );
                session_coord.mark_rpc_delivered(sid, identity.turn_id.clone());
                session_coord.clear_uncertain_input(sid, &identity.turn_id);
                ControlTurnResult::Applied
            } else {
                let recovery_owned =
                    reply.get("recoveryOwned").and_then(Value::as_bool) == Some(true);
                let disposition = trimmed_str(reply.get("disposition"))
                    .or_else(|| trimmed_str(reply.get("error")));
                if recovery_owned {
                    apply_daemon_recovery_steer_receipt(
                        session_coord,
                        sid,
                        &identity.turn_id,
                        expected_turn_id,
                        disposition.as_deref(),
                    );
                    if matches!(
                        disposition.as_deref(),
                        Some("no-active-turn" | "stale-turn" | "unsupported" | "busy")
                    ) || is_terminal_steer_rejection(disposition.as_deref())
                    {
                        session_coord.clear_uncertain_input(sid, &identity.turn_id);
                    }
                    not_applied(disposition.as_deref().unwrap_or("not_applied"))
                } else if is_terminal_steer_rejection(disposition.as_deref()) {
                    session_coord.clear_steer_receipt(sid, &identity.turn_id);
                    session_coord.clear_uncertain_input(sid, &identity.turn_id);
                    not_applied(disposition.as_deref().unwrap_or("not_applied"))
                } else {
                    mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
                    not_applied(disposition.as_deref().unwrap_or("steer_outcome_unknown"))
                }
            }
        }
        Err(rpc_err) => {
            mark_steer_unknown(session_coord, sid, &identity.turn_id, expected_turn_id);
            let reason = if rpc_err.kind == PortErrorKind::Forbidden {
                resolve_canonical_forbidden_reason(runtime, ws, &rpc_err.message, false).await
            } else {
                "rpc_unavailable".to_string()
            };
            not_applied(&reason)
        }
    };

    drop(session_coord.refresh_session(sid, false, true).await);
    Ok(result)
}
