//! Loro `manageMessageQueue(action="send")` handler (`INV-6`, `INV-8`, `REQ-WRITE-10`).
//!
//! Extracted from `rpc/turns.rs` to keep both modules well below the file-size ceiling and to
//! enforce full dual-stack symmetry with `promote_roost_queued_item_to_stream`:
//! - Unified caller authorship (`evaluate_mq_caller_authorship`) + unconditional
//!   `queue-resend:{base_id}` derivation on paused items (`resolve_promoted_mq_turn_identity`)
//! - Duplicate-ID guard against both `history` and sibling `mq` entries
//! - Config normalization (`normalize_roost_input_config`) + E2EE intent re-signing
//!   (`resolve_roost_e2ee_intent`) whenever paused, taken over, normalized, or unsigned
//! - Atomic `:s:<sid>` CAS patch updating `mq[idx]`, moving `mq[idx] -> mq[0]`, writing
//!   `humanInputReceipts[effective_id]`, and clearing `meta.queuePaused = false`
//! - Strict doc-before-meta ordering: confirm `[doc]` upload FIRST before publishing `:meta`,
//!   withholding `:meta` and returning `ManageMessageQueueResultState::Unknown` on any
//!   unconfirmed `[doc]` upload (`WriteBlocked` / `Terminal` / `OfflineOrTimeout` / `Degraded`)
//! - Monotonic `:meta` publish (`publish_send_meta_cas(..., false)`), `[:meta]` upload
//!   confirmation, `uncertain_input` clearance, catalog flush, and best-effort
//!   `session/dispatch-turn` + `mark_rpc_delivered`.

use std::collections::BTreeMap;
use std::sync::Arc;

use lody_mobile_projection::{
    ManageMessageQueueResult, ManageMessageQueueResultState, mq_item_matches_id,
};
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind, WritePrecondition};
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_access::{
    check_mid_call_local_write_block_reason, read_session_doc_root_strict,
    resolve_canonical_forbidden_reason,
};
use super::roost_write::{
    ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostUploadOutcome, clear_roost_unconfirmed_uploads,
    confirm_room_upload_bounded, evaluate_mq_caller_authorship, normalize_roost_input_config,
    resolve_promoted_mq_turn_identity, resolve_roost_e2ee_intent,
};
use super::steer::push_map_entry_set_op;
use super::turns_helpers::{
    bump_meta_message_queue_updated_at_cas, encode_mq_forbidden, publish_send_meta_cas,
};
use super::{
    S3_S4_CAS_RETRIES, apply_doc_patch_cas, best_effort_feature_rpc, encode_result,
    read_session_doc_root, trimmed_str,
};
use crate::catalog_sync::{WorkspaceCatalogCoordinator, map_to_flock_rows, scan_flock_room_all};
use crate::commands::is_precondition_failed;
use crate::error::map_client_err;
use crate::rooms::{session_doc_id, session_roost_id, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use lody_mobile_projection::session_present;
use loro_repo_client::loro_repo_types::repo_meta::upsert_doc;

fn is_duplicate_loro_mq_send_target(root: &Value, self_idx: usize, candidate_id: &str) -> bool {
    root.get("history")
        .and_then(Value::as_array)
        .is_some_and(|history| {
            history.iter().any(|entry| {
                entry.get("role").and_then(Value::as_str) == Some("user")
                    && entry.get("id").and_then(Value::as_str) == Some(candidate_id)
            })
        })
        || root.get("mq").and_then(Value::as_array).is_some_and(|mq| {
            mq.iter()
                .enumerate()
                .any(|(i, row)| i != self_idx && mq_item_matches_id(row, i, candidate_id))
        })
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

#[allow(clippy::too_many_arguments)]
pub(super) async fn send_loro_queued_item(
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
    let (initial_tx_id, initial_root) = match read_session_doc_root_strict(runtime, ns, ws, sid)
        .await
    {
        Ok(pair) => pair,
        Err(err) if err.kind == PortErrorKind::NotFound => return Ok(gone()),
        Err(err) if err.kind == PortErrorKind::Forbidden => {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            return Ok(rejected(reason));
        }
        Err(err) => return Err(err),
    };

    let machine_id = trimmed_str(meta_fields.get("machineId")).unwrap_or_default();
    let mut initial_snapshot = Some((initial_tx_id, initial_root));
    let mut expected_base_id: Option<String> = None;
    let mut committed: Option<(Value, super::roost_write::PromotedMqIdentity, Value)> = None;

    for _attempt in 0..S3_S4_CAS_RETRIES {
        let (room_tx_id, fresh) = match initial_snapshot.take() {
            Some(pair) => pair,
            None => match read_session_doc_root(doc, ReadMode::LocalOnly).await {
                Ok(pair) => pair,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    let reason =
                        resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                    return Ok(rejected(reason));
                }
                Err(err) => return Err(err),
            },
        };
        let Some((idx, cur_item)) = fresh.get("mq").and_then(Value::as_array).and_then(|mq| {
            mq.iter()
                .enumerate()
                .find(|(i, entry)| mq_item_matches_id(entry, *i, item_id))
        }) else {
            return Ok(gone());
        };
        let base_id = lody_mobile_projection::mq_item_turn_id(cur_item).unwrap_or(item_id);
        match expected_base_id.as_deref() {
            None => expected_base_id = Some(base_id.to_string()),
            Some(prev_base) if prev_base != base_id => return Ok(gone()),
            Some(_) => {}
        }

        let raw_input_config = cur_item
            .get("acpSessionConfig")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let fallback_prompt = cur_item.get("task").and_then(Value::as_str).unwrap_or("");
        let normalized_input_config =
            normalize_roost_input_config(&raw_input_config, fallback_prompt, meta_fields);

        let authorship = match evaluate_mq_caller_authorship(
            runtime,
            ws,
            &fresh,
            cur_item,
            base_id,
            false,
            &raw_input_config,
            &normalized_input_config,
        ) {
            Ok(plan) => plan,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(rejected(reason));
            }
            Err(err) => return Err(err),
        };

        let mut identity = match resolve_promoted_mq_turn_identity(
            runtime,
            ws,
            &fresh,
            cur_item,
            item_id,
            false,
            &raw_input_config,
            &normalized_input_config,
            now_ms,
        )
        .await
        {
            Ok(identity) => identity,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(rejected(reason));
            }
            Err(err) => return Err(err),
        };

        if is_duplicate_loro_mq_send_target(&fresh, idx, &identity.turn_id) {
            return Ok(rejected("duplicate_turn_id"));
        }

        let e2ee_intent = match resolve_roost_e2ee_intent(
            runtime,
            ws,
            &machine_id,
            sid,
            &identity.turn_id,
            &raw_input_config,
            &normalized_input_config,
            identity.existing_intent.take(),
        )
        .await
        {
            Ok(intent) => intent,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(rejected(reason));
            }
            Err(err) if err.kind == PortErrorKind::InvalidInput => {
                return Ok(rejected(err.message));
            }
            Err(err) => return Err(err),
        };

        let is_encrypted = matches!(
            runtime.e2ee_engine().workspace_security_mode(ws),
            WorkspaceSecurityMode::Encrypted { .. }
        );
        let has_derived_from_key = cur_item.get("derivedFrom").is_some();
        let missing_encrypted_intent =
            is_encrypted && trimmed_str(cur_item.get("e2eeIntent")).is_none();
        let has_dirty_steer_keys = raw_input_config.as_object().is_some_and(|fields| {
            [
                "_lodyDeliveryKind",
                "_lodySteerTarget",
                "_lodySteerMode",
                "e2eeIntent",
            ]
            .iter()
            .any(|key| fields.contains_key(*key))
        });
        let needs_row_rewrite = authorship.is_paused
            || authorship.takes_caller_authorship
            || raw_input_config != normalized_input_config
            || has_derived_from_key
            || missing_encrypted_intent
            || has_dirty_steer_keys;

        let mut ops = vec![
            json!({
                "op": "set",
                "path": ["mq", idx, "paused"],
                "value": false,
            }),
            json!({
                "op": "set",
                "path": ["mq", idx, "isEditing"],
                "value": false,
            }),
            json!({
                "op": "unset",
                "path": ["mq", idx, "editingStartedAt"],
            }),
        ];
        if needs_row_rewrite {
            ops.push(json!({
                "op": "set",
                "path": ["mq", idx, "userTurnId"],
                "value": identity.turn_id,
            }));
            ops.push(json!({
                "op": "set",
                "path": ["mq", idx, "operationId"],
                "value": format!("queue:{}", identity.turn_id),
            }));
            ops.push(json!({
                "op": "set",
                "path": ["mq", idx, "userId"],
                "value": identity.user_id,
            }));
            ops.push(json!({
                "op": "set",
                "path": ["mq", idx, "timestamp"],
                "value": identity.timestamp,
            }));
            ops.push(json!({
                "op": "set",
                "path": ["mq", idx, "acpSessionConfig"],
                "value": normalized_input_config,
            }));
            if let Some(ref intent) = e2ee_intent {
                ops.push(json!({
                    "op": "set",
                    "path": ["mq", idx, "e2eeIntent"],
                    "value": intent,
                }));
            } else if cur_item.get("e2eeIntent").is_some() {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", idx, "e2eeIntent"],
                }));
            }
            if cur_item.get("derivedFrom").is_some() {
                ops.push(json!({
                    "op": "unset",
                    "path": ["mq", idx, "derivedFrom"],
                }));
            }
            if authorship.takes_caller_authorship {
                if cur_item.get("author").is_some() {
                    ops.push(json!({
                        "op": "unset",
                        "path": ["mq", idx, "author"],
                    }));
                }
                if cur_item.get("userName").is_some() {
                    ops.push(json!({
                        "op": "unset",
                        "path": ["mq", idx, "userName"],
                    }));
                }
            }
        }
        if idx > 0 {
            ops.push(json!({
                "op": "move",
                "from": ["mq", idx],
                "to": ["mq", 0],
            }));
        }
        if fresh
            .get("humanInputReceipts")
            .and_then(|m| m.get(&identity.turn_id))
            .and_then(|r| r.get("userId"))
            .and_then(Value::as_str)
            .map(str::trim)
            != Some(identity.user_id.trim())
        {
            push_map_entry_set_op(
                &mut ops,
                &fresh,
                "humanInputReceipts",
                &identity.turn_id,
                json!({ "userId": identity.user_id }),
            );
        }
        if fresh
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

        if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
            return Ok(rejected(block_reason));
        }

        match apply_doc_patch_cas(doc, ops, room_tx_id).await {
            Ok(Ok(_)) => {
                let after = match read_session_doc_root(doc, ReadMode::LocalOnly).await {
                    Ok((_, doc_val)) => doc_val,
                    Err(_) => fresh,
                };
                committed = Some((after, identity, normalized_input_config));
                break;
            }
            Ok(Err(())) => continue,
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                let reason =
                    resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
                return Ok(rejected(reason));
            }
            Err(err) => return Err(err),
        }
    }

    let Some((doc_val, identity, normalized_input_config)) = committed else {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "manageMessageQueue conflicted after CAS retries",
        ));
    };

    session_coord.mark_uncertain_input(sid, identity.turn_id.clone());
    session_coord.set_doc_value_and_flush(sid, doc_val);

    // Strict doc-before-meta ordering (`INV-6`): confirm `[doc]` upload FIRST before mutating
    // `:meta` so 403/503/Degraded on `[doc]` never publishes a premature `:meta` wake.
    let remote_configured = session_coord.is_remote_configured();
    let doc_room = RoomKey::doc(session_doc_id(sid));
    let doc_upload = Box::pin(confirm_room_upload_bounded(
        runtime,
        ns,
        ws,
        sid,
        std::slice::from_ref(&doc_room),
        remote_configured,
        ROOST_UPLOAD_ACK_TIMEOUT_MS,
    ))
    .await;
    match doc_upload {
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(unknown(Some(reason)));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(unknown(reason));
        }
    }

    if let Some(block_reason) = check_mid_call_local_write_block_reason(runtime, ws).await {
        drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
        return Ok(unknown(Some(block_reason)));
    }

    if let Err(err) =
        publish_send_meta_cas(runtime, ws, ns, sid, &identity.turn_id, now_ms, false).await
    {
        if err.kind == PortErrorKind::Forbidden {
            let reason = resolve_canonical_forbidden_reason(runtime, ws, &err.message, false).await;
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(unknown(Some(reason)));
        }
        return Err(err);
    }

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
        RoostUploadOutcome::Confirmed => {}
        RoostUploadOutcome::Terminal { reason }
        | RoostUploadOutcome::WriteBlocked { reason, .. } => {
            drop(catalog_coord.flush_after_mutation().await);
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(unknown(Some(reason)));
        }
        RoostUploadOutcome::OfflineOrTimeout { reason } => {
            drop(catalog_coord.flush_after_mutation().await);
            drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
            return Ok(unknown(reason));
        }
    }

    session_coord.clear_uncertain_input(sid, &identity.turn_id);
    super::flush_catalog_after_mutation_best_effort(catalog_coord, "manageMessageQueue.loro_send")
        .await;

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
                "inputConfig": normalized_input_config,
            }),
        )
        .await
        && reply.get("accepted").and_then(Value::as_bool) == Some(true)
    {
        session_coord.mark_rpc_delivered(sid, identity.turn_id);
    }

    drop(Box::pin(session_coord.refresh_session(sid, false, true)).await);
    Ok(ManageMessageQueueResult {
        state: ManageMessageQueueResultState::Ok,
        reason: None,
    })
}

/// Outcome of publishing a newly created session's `:meta` Flock entry under CAS.
pub(super) enum CreateSessionMetaPublish {
    Published,
    Forbidden,
}

/// Atomically publishes a newly created session's `:meta` entry (`["e", doc_id] = true`,
/// `["m", doc_id, ...]`) under CAS, preserving `REQ-WRITE-23` `Err(Conflict)` on CAS exhaustion
/// and returning `Forbidden` when a mid-call custody/role/Streams block fires after doc commit.
pub(super) async fn publish_create_session_meta_cas(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    ns: &Namespace,
    doc_id: &str,
    meta_map: &[(&str, Value)],
) -> PortResult<CreateSessionMetaPublish> {
    if check_mid_call_local_write_block_reason(runtime, ws)
        .await
        .is_some()
    {
        return Ok(CreateSessionMetaPublish::Forbidden);
    }
    let mut wire_fields = Vec::with_capacity(meta_map.len());
    for (k, v) in meta_map {
        wire_fields.push(((*k).to_string(), wire_value_from_json(v)?));
    }
    for _attempt in 0..S3_S4_CAS_RETRIES {
        let latest_scan =
            match scan_flock_room_all(runtime.repo_client(), ws, RoomKey::meta()).await {
                Ok(scan) => scan,
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return Ok(CreateSessionMetaPublish::Forbidden);
                }
                Err(err) => return Err(err),
            };
        let latest_rows = map_to_flock_rows(&latest_scan.rows);
        if session_present(&latest_rows, doc_id) {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "session_already_exists",
            ));
        }
        if check_mid_call_local_write_block_reason(runtime, ws)
            .await
            .is_some()
        {
            return Ok(CreateSessionMetaPublish::Forbidden);
        }
        let ops = upsert_doc(doc_id, wire_fields.clone(), std::iter::empty::<String>());
        let pre = WritePrecondition::Cas {
            expected_room_tx_id: latest_scan.room_tx_id,
        };
        match ns.meta().batch(ops, Some(pre)).await {
            Ok(_) => return Ok(CreateSessionMetaPublish::Published),
            Err(err) if is_precondition_failed(&err) => continue,
            Err(err) => {
                let mapped = map_client_err(err);
                if mapped.kind == PortErrorKind::Forbidden {
                    return Ok(CreateSessionMetaPublish::Forbidden);
                }
                return Err(mapped);
            }
        }
    }
    Err(PortError::new(
        PortErrorKind::Conflict,
        "createSession meta publish conflicted after CAS retries",
    ))
}

pub(super) struct ManageMqPostDocCommit<'a> {
    pub(super) runtime: &'a LodyClientRuntime,
    pub(super) ws: &'a WorkspaceId,
    pub(super) ns: &'a Namespace,
    pub(super) sid: &'a SessionId,
    pub(super) catalog_coord: &'a Arc<WorkspaceCatalogCoordinator>,
    pub(super) session_coord: &'a Arc<WorkspaceSessionCoordinator>,
    pub(super) updated_doc_val: Option<Value>,
    pub(super) promote_turn_id: Option<String>,
    pub(super) mutated: bool,
    pub(super) burned_retired: bool,
    pub(super) applied_state: ManageMessageQueueResultState,
    pub(super) reject_reason: Option<String>,
    pub(super) now_ms: u64,
}

/// Finalizes a `manageMessageQueue` (`save`/`remove`/`reorder`/`lock`/`unlock`) mutation with
/// strict doc-before-meta ordering (`INV-6`) and strictly monotonic `:meta.messageQueueUpdatedAt`.
pub(super) async fn finalize_manage_mq_post_doc_mutation(
    ctx: ManageMqPostDocCommit<'_>,
) -> PortResult<Value> {
    if let Some(doc_val) = ctx.updated_doc_val {
        ctx.session_coord.set_doc_value_and_flush(ctx.sid, doc_val);
    }

    let remote_configured = ctx.session_coord.is_remote_configured();
    let cloud_synced = remote_configured || ctx.runtime.remote_streams_configured();

    if ctx.applied_state == ManageMessageQueueResultState::Ok && (ctx.mutated || ctx.burned_retired)
    {
        let mut pre_meta_rooms = vec![RoomKey::doc(session_doc_id(ctx.sid))];
        if ctx.burned_retired {
            pre_meta_rooms.push(RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(ctx.ws, ctx.sid),
            ));
        }
        let pre_upload = Box::pin(confirm_room_upload_bounded(
            ctx.runtime,
            ctx.ns,
            ctx.ws,
            ctx.sid,
            &pre_meta_rooms,
            remote_configured,
            ROOST_UPLOAD_ACK_TIMEOUT_MS,
        ))
        .await;
        match pre_upload {
            RoostUploadOutcome::Confirmed => {
                if ctx.burned_retired
                    && cloud_synced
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
                    return encode_result("manageMessageQueue", unknown(Some(reason)));
                }
            }
            RoostUploadOutcome::Terminal { reason }
            | RoostUploadOutcome::WriteBlocked { reason, .. } => {
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return encode_result("manageMessageQueue", unknown(Some(reason)));
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return encode_result("manageMessageQueue", unknown(reason));
            }
        }
    }

    let mut meta_mutated = false;
    if ctx.promote_turn_id.is_some() || ctx.mutated {
        if let Some(block_reason) =
            check_mid_call_local_write_block_reason(ctx.runtime, ctx.ws).await
        {
            drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
            return encode_result("manageMessageQueue", unknown(Some(block_reason)));
        }
        let meta_res = if let Some(turn_id) = ctx.promote_turn_id {
            publish_send_meta_cas(
                ctx.runtime,
                ctx.ws,
                ctx.ns,
                ctx.sid,
                &turn_id,
                ctx.now_ms,
                true,
            )
            .await
            .map(|_| ())
        } else {
            bump_meta_message_queue_updated_at_cas(ctx.runtime, ctx.ws, ctx.ns, ctx.sid, ctx.now_ms)
                .await
        };
        match meta_res {
            Ok(()) => {
                meta_mutated = true;
            }
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return encode_mq_forbidden(ctx.runtime, ctx.ws, &err.message, true).await;
            }
            Err(err) => {
                let reason = super::roost_access::resolve_post_commit_error_reason(
                    ctx.runtime,
                    ctx.ws,
                    &err,
                )
                .await;
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return encode_result("manageMessageQueue", unknown(Some(reason)));
            }
        }
    }

    if meta_mutated {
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
                return encode_result("manageMessageQueue", unknown(Some(reason)));
            }
            RoostUploadOutcome::OfflineOrTimeout { reason } => {
                drop(ctx.catalog_coord.flush_after_mutation().await);
                drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);
                return encode_result("manageMessageQueue", unknown(reason));
            }
        }
    }

    super::flush_catalog_after_mutation_best_effort(ctx.catalog_coord, "manageMessageQueue").await;
    drop(Box::pin(ctx.session_coord.refresh_session(ctx.sid, false, true)).await);

    encode_result(
        "manageMessageQueue",
        ManageMessageQueueResult {
            state: ctx.applied_state,
            reason: ctx.reject_reason,
        },
    )
}
