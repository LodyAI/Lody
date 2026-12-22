//! Publish a queued Roost entry after confirming its receipt and session document.

use std::collections::BTreeMap;
use std::sync::Arc;

use lody_mobile_projection::{
    ManageMessageQueueResult, ManageMessageQueueResultState, mq_item_matches_id,
};
use lody_ports::{PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind};
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_access::{
    check_mid_call_local_write_block_reason, read_session_doc_root_strict,
    resolve_canonical_forbidden_reason, resolve_post_commit_error_reason,
};
use super::roost_steer::{
    ExistingPrimaryOwnership, clear_roost_burned_primary, inspect_roost_existing_primary_ownership,
    mq_item_matches_explicit_id, peek_roost_burned_primary, record_roost_burned_primary,
    resolve_authoritative_roost_machine_id, retire_burned_primary_supersession, stable_mq_item_key,
};
use super::roost_upload_confirm::{
    RoostPendingUploadTracker, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::roost_write::{
    AtomicRoostWriteResult, ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUserEntryInput,
    atomic_write_and_seal_roost_turn, build_lody_message_envelope, build_roost_user_entry,
    load_roost_writer_identity, normalize_roost_input_config, persist_roost_control_receipt,
    publish_roost_latest_user_msg_cas, remove_mq_item_doc_cas, resolve_roost_e2ee_intent,
    resolve_roost_promoted_mq_turn_identity, roost_binding_key_b64,
};
use super::{best_effort_feature_rpc, load_session_meta_fields_cas, trimmed_str};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::rooms::{session_doc_id, session_roost_id};
use crate::roost_index_client::{
    PendingRoostDispatchRecord, remove_pending_roost_dispatch, upsert_pending_roost_dispatch,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

#[allow(clippy::too_many_arguments)]
async fn persist_pending_roost_dispatch(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    logical_turn_id: &str,
    physical_turn_id: Option<&str>,
    mq_item_id: Option<&str>,
    burned_mq_key: Option<&str>,
    now_ms: u64,
) {
    let roost = ns.roost(session_roost_id(ws, sid));
    let record = PendingRoostDispatchRecord {
        logical_turn_id: logical_turn_id.to_string(),
        physical_turn_id: physical_turn_id.map(str::to_ascii_lowercase),
        created_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
        mq_item_id: mq_item_id.map(ToOwned::to_owned),
        burned_mq_key: burned_mq_key.map(ToOwned::to_owned),
    };
    if let Err(err) = upsert_pending_roost_dispatch(&roost, &record).await {
        lody_telemetry::tracing::warn!(
            session_id = %sid.0,
            turn_id = logical_turn_id,
            error = ?err,
            "persist_pending_roost_dispatch failed"
        );
    }
}

async fn clear_pending_roost_dispatch(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    logical_turn_id: &str,
) {
    let roost = ns.roost(session_roost_id(ws, sid));
    if let Err(err) = remove_pending_roost_dispatch(&roost, logical_turn_id).await {
        lody_telemetry::tracing::debug!(
            session_id = %sid.0,
            turn_id = logical_turn_id,
            error = ?err,
            "clear_pending_roost_dispatch skipped"
        );
    }
}

fn rejected(reason: impl Into<String>) -> ManageMessageQueueResult {
    ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Rejected,
        reason: Some(reason.into()),
    }
}

fn unknown(reason: Option<String>) -> ManageMessageQueueResult {
    ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Unknown,
        reason,
    }
}

fn gone() -> ManageMessageQueueResult {
    ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Gone,
        reason: None,
    }
}

fn ok_result() -> ManageMessageQueueResult {
    ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Ok,
        reason: None,
    }
}

fn meta_turn_settled_exact(fields: &BTreeMap<String, Value>, turn_id: &str) -> bool {
    trimmed_str(fields.get("lastHandledUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(fields.get("settledActivationUserMsgId")).as_deref() == Some(turn_id)
        || trimmed_str(fields.get("lastCanceledTurn")).as_deref() == Some(turn_id)
}

/// Promotes a queued `:s:<sid>` `mq` item into `{ws}:sh:{sid}` for Roost `manageMessageQueue(send)`
/// (`REQ-WRITE-07`, `REQ-WRITE-10`).
///
/// Ordering:
/// 1. Step A: Persist `humanInputReceipts[turn_id]` in `:s:<sid>` and confirm `[doc]` upload first
///    so workspace-level 403 / offline exits cleanly with 0 Roost writes and `mq` intact.
/// 2. Step B: Write any `supersession` retiring a burned primary, seal `T_new`, track via
///    `RoostPendingUploadTracker`, and confirm `[roost]` upload:
///    - Roost-only 403 / Terminal: keep `mq`, set `last_error_403 = true`, record burned primary
///      keyed by `stable_mq_key` -> `Unknown`.
///    - `OfflineOrTimeout`: mark `uncertain_input`, clear any retired burn, CAS-remove `mq` -> `Unknown`.
///    - `Confirmed`: clear pre-sync suppression via `upload_tracker.finish`, clear retired burn, proceed.
/// 3. Step C (doc-before-meta): CAS-remove `mq` + clear `meta.queuePaused` and confirm `[doc]`
///    upload BEFORE publishing `:meta` so `:meta` never head-of-line blocks `mq` deletion.
/// 4. Step D: Monotonic `:meta` CAS (`publish_roost_latest_user_msg_cas`), confirm `[:meta]`, clear
///    `uncertain_input`, and fire best-effort `session/dispatch-turn` ONLY when `!replayed && should_dispatch`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn promote_roost_queued_item_to_stream(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    sid: &SessionId,
    doc: &DocHandle,
    meta_fields: &BTreeMap<String, Value>,
    catalog_coord: &Arc<WorkspaceCatalogCoordinator>,
    session_coord: &Arc<WorkspaceSessionCoordinator>,
    caller_machine_id: &str,
    item_id: &str,
    now_ms: u64,
) -> PortResult<ManageMessageQueueResult> {
    let machine_id =
        match resolve_authoritative_roost_machine_id(meta_fields, caller_machine_id, false) {
            Ok(mid) => mid,
            Err(reason) => return Ok(rejected(reason)),
        };
    let (_, root_val) = match read_session_doc_root_strict(runtime, ns, ws, sid).await {
        Ok(pair) => pair,
        Err(err) if err.kind == PortErrorKind::NotFound => return Ok(gone()),
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };
    let mq = root_val
        .get("mq")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let Some((item_idx, item)) = mq
        .iter()
        .enumerate()
        .find(|(i, entry)| mq_item_matches_id(entry, *i, item_id))
    else {
        return Ok(gone());
    };
    let Some(raw_input_config) = item
        .get("acpSessionConfig")
        .filter(|v| v.is_object())
        .cloned()
    else {
        return Ok(rejected("invalid_queue"));
    };

    let stable_mq_key = stable_mq_item_key(item, item_id);
    let burned_primary = match peek_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await
    {
        Ok(rec) => rec,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };

    let fallback_prompt = item.get("task").and_then(Value::as_str).unwrap_or("");
    let input_config =
        normalize_roost_input_config(&raw_input_config, fallback_prompt, meta_fields);

    let identity = match resolve_roost_promoted_mq_turn_identity(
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
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };

    let duplicate_in_other_mq = mq
        .iter()
        .enumerate()
        .any(|(i, row)| i != item_idx && mq_item_matches_explicit_id(row, &identity.turn_id));
    if duplicate_in_other_mq {
        return Ok(rejected("message_not_queued"));
    }
    let (writer_seed_b64, owner_hex) = match load_roost_writer_identity(runtime).await {
        Ok(pair) => pair,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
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
                return Ok(rejected("message_not_queued"));
            }
            Ok(ExistingPrimaryOwnership::SameOwner { primary_turn_id }) => Some(primary_turn_id),
            Ok(ExistingPrimaryOwnership::Absent) => None,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(rejected(reason));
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
        &raw_input_config,
        &input_config,
        identity.existing_intent,
    )
    .await
    {
        Ok(intent) => intent,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) if err.kind == PortErrorKind::InvalidInput => return Ok(rejected(err.message)),
        Err(err) => return Err(err),
    };
    let remote_configured = session_coord.is_remote_configured();
    let encrypted = matches!(
        runtime.e2ee_engine().workspace_security_mode(ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );

    // Step A: Persist `humanInputReceipts` in `:s:<sid>` and confirm `[doc]` BEFORE writing Roost
    // so workspace-level 403 / offline exits cleanly with 0 Roost writes and `mq` intact.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        return Ok(rejected(block_reason));
    }
    let receipt_doc = match persist_roost_control_receipt(
        doc,
        ReadMode::LocalOnly,
        &identity.turn_id,
        &identity.user_id,
        None,
    )
    .await
    {
        Ok(doc_val) => doc_val,
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };
    session_coord.set_doc_value_and_flush(sid, receipt_doc);
    let doc_room = RoomKey::doc(session_doc_id(sid));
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
    if let Some(reason) = doc_pre_upload.failure_reason(None) {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(unknown(reason));
    }

    // Step B: Retire any burned primary via `supersession`, then seal `T_new`, track via
    // `RoostPendingUploadTracker`, and confirm `[roost]` upload.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(unknown(Some(block_reason)));
    }
    if let Some(ref burned) = burned_primary {
        if let Err(err) =
            retire_burned_primary_supersession(ns, ws, sid, &writer_seed_b64, burned).await
        {
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(unknown(Some(reason)));
        }
        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(unknown(Some(block_reason)));
        }
    }

    // Human promotion omits `derivedFrom` so member-signed entries pass TS/Rust E2EE verification.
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
        match atomic_write_and_seal_roost_turn(ns, ws, sid, &writer_seed_b64, &key_b64, &envelope)
            .await
        {
            Ok(res) => res,
            Err(err) => {
                let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(unknown(Some(reason)));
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
        "user_turn",
        &identity.turn_id,
        now_ms,
        remote_configured,
    )
    .await
    {
        Ok(tracker) => tracker,
        Err(err) => {
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(unknown(Some(reason)));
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
        session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
        let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(unknown(Some(reason)));
    }

    match roost_upload {
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            // Roost-only 403 / terminal: keep `mq`, `upload_tracker.finish` already persisted
            // `last_error_403 = true`, immediately seal compensating `supersession(T_old)` in
            // local SQLite, and record `burn:` keyed by `stable_mq_key` (`REQ-WRITE-07`, `P0-1`).
            if let Err(err) = record_roost_burned_primary(
                runtime,
                ns,
                ws,
                sid,
                &writer_seed_b64,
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
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(unknown(Some(reason)));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            // `T_new` is durable in local SQLite outbox: mark uncertain, CAS-remove `mq` FIRST,
            // clear any retired `burn:` only AFTER `mq` removal commits, and persist durable
            // `disp:` so recovery publishes `:meta.latestUserMsgId` once `[roost, doc]` reach
            // cloud (`P1-4`).
            session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
            if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
                drop(session_coord.refresh_session(sid, false, true).await);
                return Ok(unknown(Some(block_reason)));
            }
            let pending_burn_key = burned_primary.as_ref().map(|_| stable_mq_key.as_str());
            match remove_mq_item_doc_cas(doc, ReadMode::LocalOnly, item_id, false).await {
                Ok(post_mq_doc) => {
                    session_coord.set_doc_value_and_flush(sid, post_mq_doc);
                    let mut remaining_burn_key = pending_burn_key;
                    if burned_primary.is_some()
                        && clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key)
                            .await
                            .is_ok()
                    {
                        remaining_burn_key = None;
                    }
                    if remote_configured {
                        persist_pending_roost_dispatch(
                            ns,
                            ws,
                            sid,
                            &identity.turn_id,
                            write_res.turn_id_hex.as_deref(),
                            None,
                            remaining_burn_key,
                            now_ms,
                        )
                        .await;
                    }
                }
                Err(err) => {
                    let retryable = remote_configured && err.kind != PortErrorKind::Forbidden;
                    if retryable {
                        persist_pending_roost_dispatch(
                            ns,
                            ws,
                            sid,
                            &identity.turn_id,
                            write_res.turn_id_hex.as_deref(),
                            Some(item_id),
                            pending_burn_key,
                            now_ms,
                        )
                        .await;
                    }
                    let fail_reason = if err.kind == PortErrorKind::Forbidden {
                        Some(
                            resolve_canonical_forbidden_reason(runtime, ws, &err.message, false)
                                .await,
                        )
                    } else {
                        reason.or(Some(err.message))
                    };
                    drop(session_coord.refresh_session(sid, false, true).await);
                    if retryable {
                        session_coord.schedule_pending_dispatch_retry(sid);
                    }
                    return Ok(unknown(fail_reason));
                }
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            if remote_configured {
                session_coord.schedule_pending_dispatch_retry(sid);
            }
            return Ok(unknown(reason));
        }
        RoostUploadOutcome::Confirmed => {}
    }

    // Step C: `[roost]` is Confirmed — CAS-remove `mq` + clear `meta.queuePaused` FIRST, clear
    // any retired `burn:` only AFTER `mq` removal commits, and confirm `[doc]` upload BEFORE
    // writing `:meta` (doc-before-meta, `P1-4`).
    session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
    let pending_burn_key = burned_primary.as_ref().map(|_| stable_mq_key.as_str());
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(unknown(Some(block_reason)));
    }

    let post_mq_doc = match remove_mq_item_doc_cas(doc, ReadMode::LocalOnly, item_id, true).await {
        Ok(doc_val) => doc_val,
        Err(err) => {
            let retryable = remote_configured && err.kind != PortErrorKind::Forbidden;
            if retryable {
                persist_pending_roost_dispatch(
                    ns,
                    ws,
                    sid,
                    &identity.turn_id,
                    write_res.turn_id_hex.as_deref(),
                    Some(item_id),
                    pending_burn_key,
                    now_ms,
                )
                .await;
            }
            let fail_reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(session_coord.refresh_session(sid, false, true).await);
            if retryable {
                session_coord.schedule_pending_dispatch_retry(sid);
            }
            return Ok(unknown(Some(fail_reason)));
        }
    };
    session_coord.set_doc_value_and_flush(sid, post_mq_doc);
    let mut remaining_burn_key = pending_burn_key;
    if burned_primary.is_some() {
        match clear_roost_burned_primary(runtime, ns, ws, sid, &stable_mq_key).await {
            Ok(()) => {
                remaining_burn_key = None;
            }
            Err(err) => {
                let retryable = remote_configured && err.kind != PortErrorKind::Forbidden;
                if retryable {
                    persist_pending_roost_dispatch(
                        ns,
                        ws,
                        sid,
                        &identity.turn_id,
                        write_res.turn_id_hex.as_deref(),
                        None,
                        remaining_burn_key,
                        now_ms,
                    )
                    .await;
                }
                let fail_reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
                drop(session_coord.refresh_session(sid, false, true).await);
                if retryable {
                    session_coord.schedule_pending_dispatch_retry(sid);
                }
                return Ok(unknown(Some(fail_reason)));
            }
        }
    }

    let doc_post_upload = confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    )
    .await;
    match doc_post_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(unknown(Some(reason)));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            if remote_configured {
                persist_pending_roost_dispatch(
                    ns,
                    ws,
                    sid,
                    &identity.turn_id,
                    write_res.turn_id_hex.as_deref(),
                    None,
                    remaining_burn_key,
                    now_ms,
                )
                .await;
            }
            drop(session_coord.refresh_session(sid, false, true).await);
            if remote_configured {
                session_coord.schedule_pending_dispatch_retry(sid);
            }
            return Ok(unknown(reason));
        }
    }

    // Step D: Publish monotonic `:meta.latestUserMsgId`, confirm `[:meta]`, clear uncertain, and
    // fire best-effort `session/dispatch-turn` ONLY when `!write_res.replayed && should_dispatch`.
    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        drop(session_coord.refresh_session(sid, false, true).await);
        return Ok(unknown(Some(block_reason)));
    }
    let published_latest = match Box::pin(publish_roost_latest_user_msg_cas(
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
        Ok(published) => published,
        Err(err) => {
            let retryable = remote_configured && err.kind != PortErrorKind::Forbidden;
            if retryable {
                persist_pending_roost_dispatch(
                    ns,
                    ws,
                    sid,
                    &identity.turn_id,
                    write_res.turn_id_hex.as_deref(),
                    None,
                    remaining_burn_key,
                    now_ms,
                )
                .await;
            }
            let reason = resolve_post_commit_error_reason(runtime, ws, &err).await;
            drop(catalog_coord.flush_after_mutation().await);
            drop(session_coord.refresh_session(sid, false, true).await);
            if retryable {
                session_coord.schedule_pending_dispatch_retry(sid);
            }
            return Ok(unknown(Some(reason)));
        }
    };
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
            clear_pending_roost_dispatch(ns, ws, sid, &identity.turn_id).await;
        }
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(catalog_coord.flush_after_mutation().await);
            drop(session_coord.refresh_session(sid, false, true).await);
            return Ok(unknown(Some(reason)));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            if remote_configured {
                persist_pending_roost_dispatch(
                    ns,
                    ws,
                    sid,
                    &identity.turn_id,
                    write_res.turn_id_hex.as_deref(),
                    None,
                    remaining_burn_key,
                    now_ms,
                )
                .await;
            }
            drop(catalog_coord.flush_after_mutation().await);
            drop(session_coord.refresh_session(sid, false, true).await);
            if remote_configured {
                session_coord.schedule_pending_dispatch_retry(sid);
            }
            return Ok(unknown(reason));
        }
    }

    session_coord.clear_uncertain_input(sid, &identity.turn_id);
    let should_dispatch = if write_res.replayed {
        false
    } else if published_latest {
        true
    } else {
        load_session_meta_fields_cas(runtime, ws, sid)
            .await
            .ok()
            .is_some_and(|(_, fresh_meta)| {
                trimmed_str(fresh_meta.get("latestUserMsgId")).as_deref()
                    == Some(identity.turn_id.as_str())
                    && !meta_turn_settled_exact(&fresh_meta, &identity.turn_id)
            })
    };
    if should_dispatch
        && !machine_id.is_empty()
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
    drop(catalog_coord.flush_after_mutation().await);
    drop(session_coord.refresh_session(sid, false, true).await);
    Ok(ok_result())
}
